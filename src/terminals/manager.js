'use strict';

const vscode = require('vscode');
const fs = require('fs/promises');
const path = require('path');
const { Run } = require('../runs/run');
const { DEFAULT_CLOSE_DELAY_SECONDS } = require('../runs/closing');
const { nextEvent } = require('../shared/async');
const { resolveWorkspacePath } = require('../workspace/paths');

const SHELL_INTEGRATION_TIMEOUT_MS = 10000;
const SETUP_TIMEOUT_MS = 10000;
const INTERRUPT_TIMEOUT_MS = 5000;
/**
 * Pagers wait for keys no agent presses, e.g. `git diff` in a terminal. PAGER is left alone on Windows,
 * where PowerShell's `help` would run `cat` as Get-Content.
 */
const NO_PAGER_ENV = process.platform === 'win32' ? { GIT_PAGER: 'cat' } : { GIT_PAGER: 'cat', PAGER: 'cat' };
/**
 * PowerShell on Windows decodes the output a program pipes to it with the console's OEM code page, so
 * UTF-8 reads as "Γ£ô" for "✓". Run first in each PowerShell terminal created here.
 */
const POWERSHELL_UTF8 = '[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)';
const MAX_COMMANDS_PER_TERMINAL = 20;
const MAX_CLOSED_TERMINALS = 20;
const NO_SHELL_INTEGRATION =
  'shell integration is not active in this terminal (cmd.exe, an unsupported shell, or "terminal.integrated.shellIntegration.enabled" is off)';

/** One command line run in a terminal through shell integration. */
class TerminalRun extends Run {
  constructor(terminal, command) {
    super(`${terminal.name} > ${command}`);
    this.terminal = terminal;
    this.command = command;
  }
}

/** Resolves with the terminal's shell integration once its shell has started, or undefined on timeout. */
async function shellIntegrationOf(terminal) {
  if (terminal.shellIntegration) {
    return terminal.shellIntegration;
  }
  const event = await nextEvent(
    vscode.window.onDidChangeTerminalShellIntegration,
    (candidate) => candidate.terminal === terminal,
    SHELL_INTEGRATION_TIMEOUT_MS,
  );
  return event?.shellIntegration;
}

/** A PowerShell terminal on Windows, where the console code page is not UTF-8. */
function isWindowsPowerShell(terminal) {
  return process.platform === 'win32' && /pwsh|powershell/i.test(terminal.state?.shell ?? vscode.env.shell ?? '');
}

function isSamePath(a, b) {
  return a !== undefined && path.relative(a, b) === '';
}

const terminalByName = (name) => vscode.window.terminals.find((terminal) => terminal.name === name);

/** Quoted names of the open terminals, for error messages. */
function openTerminalNames() {
  return vscode.window.terminals.map((terminal) => `"${terminal.name}"`).join(', ') || 'none';
}

/** Runs commands in named terminals and captures every shell-integrated command, including typed ones. */
class TerminalManager {
  constructor() {
    /** Captured commands per terminal, oldest first. @type {Map<vscode.Terminal, TerminalRun[]>} */
    this.history = new Map();
    /** Runs started here whose execution has not started yet. @type {Map<vscode.TerminalShellExecution, TerminalRun>} */
    this.pending = new Map();
    /** Exit-code receivers of running executions. @type {Map<vscode.TerminalShellExecution, (exitCode?: number) => void>} */
    this.exits = new Map();
    /** Terminals closed here, until VS Code reports the close. @type {Set<vscode.Terminal>} */
    this.closedHere = new Set();
    /** Timers of terminals that close a while after their command ended. @type {Map<vscode.Terminal, NodeJS.Timeout>} */
    this.closing = new Map();
    /** Captured commands of terminals closed here, per name, still readable with read_terminal. @type {Map<string, TerminalRun[]>} */
    this.closedHistory = new Map();
    /** Command being started per terminal name, until it is captured. @type {Map<string, string>} */
    this.reserved = new Map();
    this.disposables = [
      vscode.window.onDidStartTerminalShellExecution(({ terminal, execution }) => this.capture(terminal, execution)),
      vscode.window.onDidEndTerminalShellExecution(({ execution, exitCode }) => {
        this.exits.get(execution)?.(exitCode);
        this.exits.delete(execution);
      }),
      vscode.window.onDidCloseTerminal((terminal) => this.forget(terminal)),
    ];
  }

  /**
   * The run started here that `execution` belongs to. VS Code links an execution to the run's request by
   * the command line the shell reports, so a shell that alters the text (Windows PowerShell turns
   * characters outside its code page into "?") starts a new execution instead; the run still waiting in
   * the same terminal is its own, as a terminal runs one command at a time.
   */
  pendingRunOf(terminal, execution) {
    const linked = this.pending.get(execution);
    if (linked) {
      this.pending.delete(execution);
      return linked;
    }
    for (const [requested, run] of this.pending) {
      if (run.terminal === terminal) {
        this.pending.delete(requested);
        return run;
      }
    }
    return undefined;
  }

  /** Mirrors an execution's output into its run, which ends once the output is drained and the exit code known. */
  async capture(terminal, execution) {
    const run = this.pendingRunOf(terminal, execution) ?? this.record(new TerminalRun(terminal, execution.commandLine.value));
    const exitCode = new Promise((resolve) => this.exits.set(execution, resolve));
    run.setRunning();
    try {
      // read() must be called right away, or the start of the output is lost.
      for await (const data of execution.read()) {
        run.append(data);
      }
      run.finish('exited', await exitCode);
    } catch {
      run.finish('failed');
    } finally {
      this.exits.delete(execution);
    }
  }

  /** Keeps `run` in its terminal's history, dropping the oldest ended runs beyond the limit. */
  record(run) {
    const runs = this.history.get(run.terminal) ?? [];
    runs.push(run);
    const excess = runs.length - MAX_COMMANDS_PER_TERMINAL;
    // Only ended runs are dropped: a live run still has waiters and an auto-close listener on it.
    runs.filter((candidate) => candidate.ended).slice(0, Math.max(excess, 0)).forEach((dropped) => {
      runs.splice(runs.indexOf(dropped), 1);
      dropped.dispose();
    });
    this.history.set(run.terminal, runs);
    return run;
  }

  forget(terminal) {
    clearTimeout(this.closing.get(terminal));
    this.closing.delete(terminal);
    const runs = this.history.get(terminal) ?? [];
    this.history.delete(terminal);
    this.reserved.delete(terminal.name);
    for (const [execution, run] of this.pending) {
      if (run.terminal === terminal) {
        this.pending.delete(execution);
      }
    }
    runs.forEach((run) => run.finish('terminated'));
    if (this.closedHere.delete(terminal)) {
      this.closedHistory.get(terminal.name)?.forEach((run) => run.dispose());
      this.closedHistory.delete(terminal.name);
      this.closedHistory.set(terminal.name, runs);
      const excess = this.closedHistory.size - MAX_CLOSED_TERMINALS;
      [...this.closedHistory.keys()].slice(0, Math.max(excess, 0)).forEach((name) => {
        this.closedHistory.get(name).forEach((run) => run.dispose());
        this.closedHistory.delete(name);
      });
      return;
    }
    runs.forEach((run) => run.dispose());
  }

  /**
   * Closes the terminal `delayMs` after `run` ends, so the user can read it first; its commands stay
   * readable by terminal name. While it waits, a new run_in_terminal with the same name gets a new
   * terminal, and a command the user types into it keeps it open.
   */
  closeWhenEnded(run, delayMs) {
    run.onEnded(() => {
      const { terminal } = run;
      if (!vscode.window.terminals.includes(terminal)) {
        return;
      }
      const timer = setTimeout(() => {
        this.closing.delete(terminal);
        if (this.latest(terminal) === run) {
          this.closeNow(terminal);
        }
      }, delayMs);
      this.closing.set(terminal, timer);
    });
  }

  /** Disposes a terminal; its commands stay readable by its name. */
  closeNow(terminal) {
    clearTimeout(this.closing.get(terminal));
    this.closing.delete(terminal);
    this.closedHere.add(terminal);
    terminal.dispose();
  }

  latest(terminal) {
    return this.history.get(terminal)?.at(-1);
  }

  execute(terminal, shellIntegration, command) {
    const run = this.record(new TerminalRun(terminal, command));
    this.pending.set(shellIntegration.executeCommand(command), run);
    return run;
  }

  /**
   * Runs a step a command needs first, such as a `cd`, and throws when it fails. With `hidden`, the step
   * stays out of the terminal's history, so read_terminal never returns it.
   */
  async prepare(terminal, shellIntegration, command, { hidden = false } = {}) {
    const step = hidden ? new TerminalRun(terminal, command) : this.execute(terminal, shellIntegration, command);
    if (hidden) {
      this.pending.set(shellIntegration.executeCommand(command), step);
    }
    const { reason } = await step.waitFor({ timeoutMs: SETUP_TIMEOUT_MS });
    if (reason === 'timeout' || step.exitCode) {
      const outcome = reason === 'timeout' ? `did not finish within ${SETUP_TIMEOUT_MS / 1000}s` : `failed with exit code ${step.exitCode}`;
      throw new Error(`${command} ${outcome}: ${step.lines.join(' ')}`);
    }
  }

  /**
   * Runs `command` in the terminal named `name`, created in `cwd` when missing; an existing terminal
   * changes to `cwd` first. The terminal closes `close_delay_seconds` after the command ends, unless
   * `keep_open`. Returns the run, or the reason the command was sent without capture.
   * @returns {Promise<{ run?: TerminalRun, reason?: string }>}
   */
  async run({ command, cwd, terminal: name, keep_open, close_delay_seconds = DEFAULT_CLOSE_DELAY_SECONDS }) {
    const directory = cwd && resolveWorkspacePath(cwd);
    // A shell started in a missing directory never reports shell integration, so fail early instead.
    if (directory && !(await fs.stat(directory).catch(() => undefined))?.isDirectory()) {
      throw new Error(`No directory at ${directory}.`);
    }
    let terminal = this.liveTerminal(name, { forNewCommand: true });
    const latest = terminal && this.latest(terminal);
    const busy = this.reserved.get(name) ?? (latest && !latest.ended ? latest.command : undefined);
    if (busy !== undefined) {
      throw new Error(`Terminal "${name}" is still running "${busy}". Use another terminal name, or wait for it with read_terminal.`);
    }
    // Reserved until the command is captured, so a second call during the shell start cannot share the terminal.
    this.reserved.set(name, command);
    try {
      const changeDirectory =
        terminal && directory && !isSamePath(terminal.shellIntegration?.cwd?.fsPath, directory)
          ? `cd "${directory}"`
          : undefined;
      const created = !terminal;
      terminal ??= vscode.window.createTerminal({ name, cwd: directory, env: NO_PAGER_ENV });
      terminal.show(true);

      const shellIntegration = await shellIntegrationOf(terminal);
      if (!shellIntegration) {
        [changeDirectory, command].filter(Boolean).forEach((line) => terminal.sendText(line));
        return { reason: NO_SHELL_INTEGRATION };
      }
      if (created && isWindowsPowerShell(terminal)) {
        await this.prepare(terminal, shellIntegration, POWERSHELL_UTF8, { hidden: true });
      }
      if (changeDirectory) {
        await this.prepare(terminal, shellIntegration, changeDirectory);
      }
      const run = this.execute(terminal, shellIntegration, command);
      if (!keep_open) {
        this.closeWhenEnded(run, close_delay_seconds * 1000);
      }
      return { run };
    } finally {
      this.reserved.delete(name);
    }
  }

  /**
   * Latest captured command of a terminal, or of the last auto-closed terminal of that name; with
   * `commandFilter`, the latest whose command line contains it.
   */
  find(name, commandFilter) {
    // A terminal still closing keeps its commands until VS Code reports the close.
    const terminal = this.liveTerminal(name) ?? terminalByName(name);
    const runs = terminal ? this.history.get(terminal) : this.closedHistory.get(name);
    if (!terminal && !runs) {
      throw new Error(`No terminal "${name}". Open terminals: ${openTerminalNames()}.`);
    }
    const needle = commandFilter?.toLowerCase();
    const run = (runs ?? []).findLast(
      (candidate) => !needle || candidate.command.toLowerCase().includes(needle),
    );
    if (!run) {
      const what = needle ? `command containing "${commandFilter}"` : 'command';
      throw new Error(
        `No ${what} captured in terminal "${name}". Only commands run with shell integration since the extension started are captured.`,
      );
    }
    return run;
  }

  /** The open terminals with their latest command; `closing` marks one about to close. */
  list() {
    return vscode.window.terminals.map((terminal) => ({
      terminal,
      latest: this.latest(terminal),
      closing: this.closing.has(terminal) || this.closedHere.has(terminal),
    }));
  }

  /** Clears the terminal's screen and drops its finished commands. */
  async clear(name) {
    const terminal = this.terminalNamed(name);
    const previous = vscode.window.activeTerminal;
    terminal.show(true);
    await vscode.commands.executeCommand('workbench.action.terminal.clear');
    if (previous && previous !== terminal) {
      previous.show(true);
    }
    const runs = this.history.get(terminal) ?? [];
    runs.filter((run) => run.ended).forEach((run) => run.dispose());
    this.history.set(terminal, runs.filter((run) => !run.ended));
  }

  /**
   * Types `text` into a terminal, e.g. an answer to a prompt; `interrupt` presses Ctrl+C first and waits
   * for the running command to end, as text typed at once would be lost or answer a prompt of the
   * stopping program ("Terminate batch job (Y/N)?"). Text with Enter typed at the shell prompt runs as a
   * captured command. Returns the run that receives the input, if one is running, and whether the text
   * was held back because the interrupted command did not end.
   * @returns {Promise<{ run?: TerminalRun, held?: boolean }>}
   */
  async send(name, { text, enter, interrupt }) {
    const terminal = this.terminalNamed(name);
    let running = this.running(terminal);
    if (interrupt) {
      terminal.sendText('\x03', false);
      if (running) {
        if ((await running.waitFor({ timeoutMs: INTERRUPT_TIMEOUT_MS })).reason === 'timeout') {
          return { run: running, held: text !== undefined };
        }
        if (text === undefined) {
          return { run: running };
        }
        running = undefined;
      }
    }
    if (text === undefined) {
      return { run: running };
    }
    if (!running && enter && terminal.shellIntegration) {
      return { run: this.execute(terminal, terminal.shellIntegration, text) };
    }
    terminal.sendText(text, enter);
    return { run: running };
  }

  running(terminal) {
    const latest = this.latest(terminal);
    return latest && !latest.ended ? latest : undefined;
  }

  /** Closes a terminal, which ends what runs in it; its captured commands stay readable by its name. */
  close(name) {
    const terminal = this.terminalNamed(name);
    const running = this.latest(terminal);
    this.closeNow(terminal);
    return running && !running.ended ? running : undefined;
  }

  /**
   * The open terminal named `name`. A terminal closed here, or whose shell exited, stays listed until VS
   * Code reports the close, and is skipped. A terminal waiting to close still takes input and can be
   * closed, but `forNewCommand` skips it, so a new command does not land in a terminal about to close.
   */
  liveTerminal(name, { forNewCommand = false } = {}) {
    return vscode.window.terminals.findLast(
      (terminal) =>
        terminal.name === name &&
        !this.closedHere.has(terminal) &&
        !terminal.exitStatus &&
        !(forNewCommand && this.closing.has(terminal)),
    );
  }

  terminalNamed(name) {
    const terminal = this.liveTerminal(name);
    if (!terminal) {
      throw new Error(`No terminal "${name}". Open terminals: ${openTerminalNames()}.`);
    }
    return terminal;
  }

  dispose() {
    this.closing.forEach((timer) => clearTimeout(timer));
    [...this.history.values(), ...this.closedHistory.values()].flat().forEach((run) => run.dispose());
    this.disposables.forEach((disposable) => disposable.dispose());
  }
}

module.exports = { TerminalManager, openTerminalNames };
