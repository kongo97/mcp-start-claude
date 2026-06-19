import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

export interface LaunchParams {
  /** Percorso (assoluto o relativo a baseDir) della cartella di progetto. */
  projectPath: string;
  /** Prompt iniziale opzionale con cui avviare la sessione di Claude Code. */
  prompt?: string;
  /**
   * Radice consentita (path assoluto, già risolto via realpath). Il tool può
   * aprire SOLO cartelle al suo interno.
   */
  baseDir: string;
}

export interface LaunchResult {
  pid: number;
  resolvedPath: string;
  terminal: string;
}

/**
 * Specifica di un emulatore di terminale: il nome del binario e la funzione che
 * costruisce gli argomenti per eseguire `bash -l <script>` al suo interno.
 * Lo script fa già `cd` nella cartella, quindi i flag di working-directory sono
 * solo un di più (utili per il titolo/tab) e non indispensabili.
 */
interface TerminalSpec {
  name: string;
  args: (scriptPath: string, title: string, dir: string) => string[];
}

/** Windows Terminal su WSL: entra nel distro, nella cartella, ed esegue lo script. */
const WT_TERMINAL: TerminalSpec = {
  name: "wt.exe",
  args: (scriptPath, title, dir) => {
    const distro = process.env.WSL_DISTRO_NAME;
    return [
      "new-tab",
      "--title",
      title,
      "wsl.exe",
      ...(distro ? ["-d", distro] : []),
      "--cd",
      dir,
      "--",
      "bash",
      "-l",
      scriptPath,
    ];
  },
};

/** Terminali Linux in ordine di preferenza (i più diffusi per primi). */
const LINUX_TERMINALS: TerminalSpec[] = [
  { name: "gnome-terminal", args: (s, _t, d) => [`--working-directory=${d}`, "--", "bash", "-l", s] },
  { name: "ptyxis", args: (s, _t, d) => [`--working-directory=${d}`, "--", "bash", "-l", s] },
  { name: "konsole", args: (s, _t, d) => ["--workdir", d, "-e", "bash", "-l", s] },
  { name: "xfce4-terminal", args: (s, _t, d) => [`--working-directory=${d}`, "-x", "bash", "-l", s] },
  { name: "tilix", args: (s, _t, d) => [`--working-directory=${d}`, "-e", `bash -l ${s}`] },
  { name: "terminator", args: (s, _t, d) => [`--working-directory=${d}`, "-x", "bash", "-l", s] },
  { name: "alacritty", args: (s, _t, d) => ["--working-directory", d, "-e", "bash", "-l", s] },
  { name: "kitty", args: (s, _t, d) => ["--directory", d, "bash", "-l", s] },
  { name: "wezterm", args: (s, _t, d) => ["start", "--cwd", d, "--", "bash", "-l", s] },
  { name: "foot", args: (s, _t, d) => [`--working-directory=${d}`, "bash", "-l", s] },
  // Fallback generico Debian/Ubuntu, poi xterm come ultima spiaggia.
  { name: "x-terminal-emulator", args: (s, _t, _d) => ["-e", "bash", "-l", s] },
  { name: "xterm", args: (s, t, _d) => ["-T", t, "-e", "bash", "-l", s] },
];

function isWsl(): boolean {
  if (process.env.WSL_DISTRO_NAME) return true;
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/** Vero se è disponibile un server grafico (X11 o Wayland). */
function hasDisplay(): boolean {
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/** Verifica se un comando è invocabile. */
function commandExists(cmd: string): boolean {
  return (
    spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" })
      .status === 0
  );
}

/**
 * Risolve il percorso assoluto del binario `claude` lato server, dove
 * l'ambiente (PATH, eventuale nvm) è già caricato: così lo script lanciato nel
 * nuovo terminale non deve ricostruirlo.
 */
function resolveClaudeBin(): string {
  const r = spawnSync("/bin/bash", ["-lc", "command -v claude"], {
    encoding: "utf8",
  });
  const found = r.stdout?.trim();
  if (found && existsSync(found)) return found;
  return "claude";
}

/**
 * Sceglie il terminale da usare. Priorità ai terminali Linux (target primario);
 * `wt.exe` solo come fallback su WSL.
 */
function pickTerminal(): TerminalSpec {
  const override = process.env.MCP_TERMINAL;
  if (override) {
    const all = [...LINUX_TERMINALS, WT_TERMINAL];
    const found = all.find(
      (t) => t.name === override || t.name === `${override}.exe`,
    );
    if (!found) {
      throw new Error(
        `MCP_TERMINAL="${override}" non riconosciuto. Valori validi: ` +
          all.map((t) => t.name).join(", "),
      );
    }
    return found;
  }

  // Linux first.
  for (const t of LINUX_TERMINALS) {
    if (commandExists(t.name)) {
      if (!hasDisplay()) {
        throw new Error(
          `Trovato "${t.name}" ma nessun display grafico (DISPLAY/WAYLAND_DISPLAY ` +
            "assenti): sessione headless. Avvia Claude Code direttamente, oppure " +
            "esegui il server in un ambiente con interfaccia grafica.",
        );
      }
      return t;
    }
  }

  // Fallback WSL.
  if (commandExists("wt.exe")) return WT_TERMINAL;

  throw new Error(
    "Nessun terminale grafico trovato. Installane uno (es. gnome-terminal, " +
      "konsole, xterm) o imposta MCP_TERMINAL.",
  );
}

/** Quoting POSIX per inserire una stringa in modo sicuro tra apici singoli. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Risolve e valida la cartella di progetto. Se è impostata BASE_DIR i percorsi
 * relativi vengono risolti al suo interno e si impedisce di uscirne (anti path
 * traversal), così il server può essere ristretto a una radice di lavoro.
 */
function resolveProjectPath(projectPath: string, baseDir: string): string {
  // Un projectPath assoluto resta tale; uno relativo è risolto dentro baseDir.
  const resolved = resolve(baseDir, projectPath);

  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`La cartella di progetto non esiste: ${resolved}`);
  }

  // Confronto sui path reali (realpath) per bloccare anche i symlink che
  // puntano fuori dalla radice consentita.
  const realTarget = realpathSync(resolved);
  if (realTarget !== baseDir && !realTarget.startsWith(baseDir + sep)) {
    throw new Error(
      `Accesso negato: "${projectPath}" è fuori dalla radice consentita (${baseDir}).`,
    );
  }
  return realTarget;
}

/**
 * Genera uno script di avvio temporaneo. Usare un file evita problemi di
 * quoting su più livelli (terminale → bash) e si autoelimina dopo l'avvio di
 * Claude Code, lasciando però aperta una shell interattiva.
 */
function writeLaunchScript(
  projectDir: string,
  claudeBin: string,
  prompt?: string,
): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-start-claude-"));
  const scriptPath = join(dir, "launch.sh");

  // Remote Control abilitato all'avvio tramite il flag CLI dedicato. Attivo di
  // default; disattivabile con CLAUDE_REMOTE_CONTROL=0 (o false/off/no).
  const rc = process.env.CLAUDE_REMOTE_CONTROL;
  const remoteControl =
    rc === undefined || !["0", "false", "off", "no"].includes(rc.toLowerCase());

  const parts = [shQuote(claudeBin)];
  // Il prompt va PRIMA del flag: `--remote-control [name]` ha un argomento
  // opzionale e altrimenti consumerebbe il prompt come nome della sessione.
  if (prompt?.trim()) parts.push(shQuote(prompt.trim()));
  if (remoteControl) parts.push("--remote-control");
  const claudeInvocation = parts.join(" ");

  const script = `#!/usr/bin/env bash
cd ${shQuote(projectDir)} || { echo "Impossibile entrare in ${projectDir}"; exec bash; }
echo "▶  Claude Code — ${projectDir}"
${claudeInvocation}
status=$?
rm -f -- "$0"
echo
echo "(Claude Code è terminato con codice $status. Shell interattiva disponibile.)"
exec bash
`;
  writeFileSync(scriptPath, script, { mode: 0o700 });
  return scriptPath;
}

export function launchClaudeCode(params: LaunchParams): LaunchResult {
  const projectDir = resolveProjectPath(params.projectPath, params.baseDir);
  const terminal = pickTerminal();
  const claudeBin = resolveClaudeBin();
  const scriptPath = writeLaunchScript(projectDir, claudeBin, params.prompt);
  const title = `Claude Code: ${projectDir}`;

  const args = terminal.args(scriptPath, title, projectDir);
  const child = spawn(terminal.name, args, {
    detached: true,
    stdio: "ignore",
  });

  // Lo spawn può fallire in modo asincrono (es. binario assente): senza questo
  // listener un evento 'error' non gestito farebbe crashare l'intero server.
  child.on("error", (err) => {
    console.error(
      `[mcp-start-claude] spawn "${terminal.name}" fallito:`,
      err.message,
    );
  });
  child.unref();

  if (typeof child.pid !== "number") {
    throw new Error(
      `Impossibile avviare il terminale "${terminal.name}". Verifica che sia ` +
        "installato o imposta MCP_TERMINAL.",
    );
  }

  return { pid: child.pid, resolvedPath: projectDir, terminal: terminal.name };
}
