// Virtual sandbox paths in shell commands → real host directories, for the
// LocalSubprocessSandbox (no container, so `/workspace`, `/mnt/session/outputs`
// and `/mnt/memory` do not exist on the host).
//
// A global substitution corrupts literal content: a URL parameter
// (`?path=/workspace/x`) sent the host path to a remote server, a Dockerfile
// written with `WORKDIR /workspace` got the host path baked in, and
// `/workspace@archive` matched as a path. This is a small shell-word
// scanner instead: a virtual root is translated only where the SHELL (or a
// program reading a code string) would open it as a path on this host.
//
// Translated:
//   - unquoted path words, at the start of a word or after `=`, `<`, `>`,
//     whitespace or `;&|()` (`cd /workspace`, `OUT=/mnt/session/outputs`,
//     `echo hi > /mnt/session/outputs/a.md`), also inside `$(…)`/`…`;
//   - a double-quoted string that starts with the path at a word boundary
//     (`ls "/workspace/src"`, `--out="/mnt/session/outputs/r"`);
//   - inside a double-quoted string or an UNQUOTED-delimiter heredoc body,
//     a path right after `'`, `(`, `,` or `[` — a code literal such as
//     `python3 -c "open('/mnt/session/outputs/x','w')"`.
// Never translated:
//   - single-quoted strings (`'…'`, `$'…'`) and QUOTED-delimiter heredoc
//     bodies (`<<'EOF'`, `<<"EOF"`, `<<\EOF`): literal by shell semantics.
//     Tradeoff: `python3 -c 'open("/mnt/session/outputs/x","w")'` is NOT
//     translated and fails on a host without /mnt; scripts that build paths
//     themselves should use $OMA_OUTPUTS_DIR / $OMA_WORKSPACE_DIR /
//     $OMA_MEMORY_DIR (always exported) instead.
//   - prose inside double quotes / heredocs (a path after whitespace or `"`:
//     `echo "WORKDIR /workspace" > Dockerfile`, JSON `{\"p\":\"/workspace\"}`);
//   - anything in a whitespace-delimited token that has `://` before it
//     (URLs, including their query parameters);
//   - a root that continues as a longer name (`/workspace@archive`,
//     `/workspace-old`, `/mnt/memory2`) or sits inside a longer path
//     (`/home/me/workspace`, `file:///workspace`, `~/workspace`);
//   - comments, and `$((…))` arithmetic (so `1<<2` is not read as a heredoc).
// Each root is replaced at most once per occurrence (single pass), and only
// with a target that needs no shell quoting.

export interface SandboxPathTargets {
  workspace: string;
  outputs?: string | null;
  memory?: string | null;
}

/** Longest first so `/mnt/session/outputs` wins over shorter prefixes. */
const ROOTS = ["/mnt/session/outputs", "/mnt/memory", "/workspace"] as const;
type Root = (typeof ROOTS)[number];

/** Host paths we splice into a shell command verbatim: no quoting needed in
 *  any context (bare, '…' or "…"). A path with anything else is skipped. */
const SHELL_SAFE_PATH_RE = /^[\w./+@%,:-]+$/;

const WS = new Set([" ", "\t", "\n", "\r"]);
/** Chars after which an unquoted word (and so a path) starts. */
const PLAIN_BOUNDARY = new Set([...WS, ";", "&", "|", "(", ")", "<", ">", "=", "`"]);
/** Chars that end an unquoted path component. */
const PLAIN_FOLLOW = new Set([...WS, ";", "&", "|", "(", ")", "<", ">", "`"]);
/** Inside "…" / an unquoted heredoc: a path counts only as a code literal. */
const TEXT_BOUNDARY = new Set(["'", "(", ",", "["]);
const TEXT_FOLLOW = new Set([...WS, '"', "'", ")", ",", "]", ";", "`"]);

type Frame =
  | { kind: "plain"; close: ")" | "`" | null; parens: number }
  | { kind: "dq" };

interface PendingHeredoc {
  delim: string;
  quoted: boolean;
  stripTabs: boolean;
}

/**
 * Rewrite the sandbox's virtual absolute paths in a shell command to real
 * host directories. A null / shell-unsafe target leaves that root untouched.
 */
export function rewriteSandboxPaths(command: string, dirs: SandboxPathTargets): string {
  const targets = new Map<Root, string>();
  const add = (root: Root, dir: string | null | undefined) => {
    if (dir && SHELL_SAFE_PATH_RE.test(dir)) targets.set(root, dir);
  };
  add("/workspace", dirs.workspace);
  add("/mnt/session/outputs", dirs.outputs);
  add("/mnt/memory", dirs.memory);
  if (targets.size === 0) return command;
  if (![...targets.keys()].some((root) => command.includes(root))) return command;
  return new Scanner(command, targets).run();
}

class Scanner {
  private out = "";
  private i = 0;
  private boundary = true;
  private readonly stack: Frame[] = [{ kind: "plain", close: null, parens: 0 }];
  private readonly pending: PendingHeredoc[] = [];

  constructor(
    private readonly s: string,
    private readonly targets: Map<Root, string>,
  ) {}

  run(): string {
    const s = this.s;
    while (this.i < s.length) {
      const frame = this.stack[this.stack.length - 1]!;
      if (frame.kind === "dq") this.stepDoubleQuoted();
      else this.stepPlain(frame);
    }
    return this.out;
  }

  private copy(n: number, boundaryAfter = false): void {
    this.out += this.s.slice(this.i, this.i + n);
    this.i += n;
    this.boundary = boundaryAfter;
  }

  private stepPlain(frame: Extract<Frame, { kind: "plain" }>): void {
    const s = this.s;
    const c = s[this.i]!;
    const next = s[this.i + 1];

    if (c === "\\") return this.copy(2);
    if (c === "'") return this.copy(closingIndex(s, "'", this.i + 1) - this.i);
    if (c === "$" && next === "'") return this.copy(ansiCEnd(s, this.i + 2) - this.i);
    if (c === "$" && next === "(" && s[this.i + 2] === "(") {
      return this.copy(arithmeticEnd(s, this.i + 3) - this.i);
    }
    if (c === "$" && next === "(") {
      this.copy(2, true);
      this.stack.push({ kind: "plain", close: ")", parens: 0 });
      return;
    }
    if (c === '"') {
      const atBoundary = this.boundary;
      this.copy(1, atBoundary);
      this.stack.push({ kind: "dq" });
      return;
    }
    if (c === "`") {
      this.copy(1, true);
      if (frame.close === "`") this.stack.pop();
      else this.stack.push({ kind: "plain", close: "`", parens: 0 });
      return;
    }
    if (c === "(") {
      frame.parens++;
      return this.copy(1, true);
    }
    if (c === ")") {
      if (frame.parens > 0) frame.parens--;
      else if (frame.close === ")") this.stack.pop();
      return this.copy(1, true);
    }
    if (c === "#" && this.boundary) {
      const nl = s.indexOf("\n", this.i);
      return this.copy((nl === -1 ? s.length : nl) - this.i);
    }
    if (c === "<" && next === "<") {
      if (s[this.i + 2] === "<") return this.copy(3, true); // here-string
      return this.readHeredocOperator();
    }
    if (c === "\n") {
      this.copy(1, true);
      if (this.pending.length > 0) this.readHeredocBodies();
      return;
    }
    if (c === "/" && this.boundary && this.tryTranslate(PLAIN_FOLLOW)) return;
    this.copy(1, PLAIN_BOUNDARY.has(c));
  }

  private stepDoubleQuoted(): void {
    const s = this.s;
    const c = s[this.i]!;
    // `\"` is NOT a boundary: JSON like {\"p\":\"/workspace\"} stays literal.
    if (c === "\\") return this.copy(2);
    if (c === '"') {
      this.stack.pop();
      return this.copy(1);
    }
    if (c === "$" && s[this.i + 1] === "(" && s[this.i + 2] === "(") {
      return this.copy(arithmeticEnd(s, this.i + 3) - this.i);
    }
    if (c === "$" && s[this.i + 1] === "(") {
      this.copy(2, true);
      this.stack.push({ kind: "plain", close: ")", parens: 0 });
      return;
    }
    if (c === "`") {
      this.copy(1, true);
      this.stack.push({ kind: "plain", close: "`", parens: 0 });
      return;
    }
    if (c === "/" && this.boundary && this.tryTranslate(TEXT_FOLLOW)) return;
    this.copy(1, TEXT_BOUNDARY.has(c));
  }

  /** At a `/` on a boundary: replace a whole virtual root, if one starts here. */
  private tryTranslate(follow: Set<string>): boolean {
    const s = this.s;
    for (const root of ROOTS) {
      const target = this.targets.get(root);
      if (!target || !s.startsWith(root, this.i)) continue;
      const after = s[this.i + root.length];
      if (after !== undefined && after !== "/" && !follow.has(after)) return false;
      if (this.inUrlToken()) return false;
      this.out += target;
      this.i += root.length;
      this.boundary = false;
      return true;
    }
    return false;
  }

  /** `://` earlier in the same whitespace-delimited token: a URL. */
  private inUrlToken(): boolean {
    let start = this.i;
    while (start > 0 && !WS.has(this.s[start - 1]!)) start--;
    return this.s.slice(start, this.i).includes("://");
  }

  /** `<<` / `<<-` and its delimiter word; the body starts after the line. */
  private readHeredocOperator(): void {
    const s = this.s;
    let j = this.i + 2;
    const stripTabs = s[j] === "-";
    if (stripTabs) j++;
    while (s[j] === " " || s[j] === "\t") j++;
    let delim = "";
    let quoted = false;
    while (j < s.length && !WS.has(s[j]!) && !";&|()<>".includes(s[j]!)) {
      const ch = s[j]!;
      if (ch === "'" || ch === '"') {
        quoted = true;
        const close = s.indexOf(ch, j + 1);
        const stop = close === -1 ? s.length : close;
        delim += s.slice(j + 1, stop);
        j = close === -1 ? s.length : close + 1;
      } else if (ch === "\\") {
        quoted = true;
        delim += s[j + 1] ?? "";
        j += 2;
      } else {
        delim += ch;
        j++;
      }
    }
    this.copy(j - this.i);
    if (delim) this.pending.push({ delim, quoted, stripTabs });
  }

  /** Heredoc bodies after the newline that ended their command line. */
  private readHeredocBodies(): void {
    const s = this.s;
    for (const doc of this.pending.splice(0)) {
      while (this.i < s.length) {
        const nl = s.indexOf("\n", this.i);
        const lineEnd = nl === -1 ? s.length : nl;
        const lineNext = nl === -1 ? s.length : nl + 1;
        const line = s.slice(this.i, lineEnd);
        if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delim) {
          this.copy(lineNext - this.i, true);
          break;
        }
        if (doc.quoted) this.copy(lineNext - this.i);
        else this.translateTextUntil(lineNext);
      }
    }
    this.boundary = true;
  }

  /** Unquoted-heredoc text: expanded like "…", so code literals only. */
  private translateTextUntil(end: number): void {
    this.boundary = false;
    while (this.i < end) {
      const c = this.s[this.i]!;
      if (c === "\\") {
        this.copy(Math.min(2, end - this.i));
        continue;
      }
      if (c === "/" && this.boundary && this.tryTranslate(TEXT_FOLLOW)) continue;
      this.copy(1, TEXT_BOUNDARY.has(c));
    }
  }
}

/** Index just past the closing `quote` (or the end of input when unclosed). */
function closingIndex(s: string, quote: string, from: number): number {
  const end = s.indexOf(quote, from);
  return end === -1 ? s.length : end + 1;
}

/** End of a `$'…'` string, whose `\'` does not close it. */
function ansiCEnd(s: string, from: number): number {
  let j = from;
  while (j < s.length) {
    if (s[j] === "\\") j += 2;
    else if (s[j] === "'") return j + 1;
    else j++;
  }
  return s.length;
}

/** End of `$((…))`: past the parenthesis that balances the opening pair. */
function arithmeticEnd(s: string, from: number): number {
  let depth = 2;
  let j = from;
  while (j < s.length && depth > 0) {
    if (s[j] === "(") depth++;
    else if (s[j] === ")") depth--;
    j++;
  }
  return j;
}
