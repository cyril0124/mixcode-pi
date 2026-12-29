import { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Component } from '@earendil-works/pi-tui';

type Scope = "global" | "local" | "memory";

interface MigrationContext {
    filePath: string;
    appliedMigrations: readonly string[];
    fromVersion: number | string;
    toVersion: number | string;
}
type MigrationMessageFactory<TConfig> = (before: TConfig, after: TConfig, filePath: string, ctx: MigrationContext) => string | undefined;
interface Migration<TConfig> {
    name: string;
    version?: number | string;
    shouldRun?: (config: TConfig, ctx: MigrationContext) => boolean;
    message?: string | MigrationMessageFactory<TConfig>;
    run: (config: TConfig, filePath: string, ctx: MigrationContext) => Promise<TConfig> | TConfig;
}
type ProjectState = "pending" | "trusted" | "untrusted";
interface ConfigStore<TConfig extends object, TResolved extends object> {
    getScopeState?(scope: Scope): ProjectState;
    getScopePath?(scope: Scope): string | null;
    getConfig(): TResolved;
    getRawConfig(scope: Scope): TConfig | null;
    hasScope(scope: Scope): boolean;
    hasConfig(scope: Scope): boolean;
    getEnabledScopes(): Scope[];
    save(scope: Scope, config: TConfig): Promise<void>;
}
declare class ConfigLoader<TConfig extends object, TResolved extends object> implements ConfigStore<TConfig, TResolved> {
    private globalConfig;
    private localConfig;
    private memoryConfig;
    private resolved;
    private pendingMessages;
    private readonly scopes;
    private readonly globalPath;
    private localPath;
    private projectState;
    private readonly defaults;
    private readonly extensionName;
    private readonly migrations;
    private readonly versionScheme;
    private readonly schemaUrl?;
    private readonly afterMerge?;
    constructor(extensionName: string, defaults: TResolved, options?: {
        scopes?: Scope[];
        migrations?: Migration<TConfig>[];
        schemaUrl?: string;
        afterMerge?: (resolved: TResolved, global: TConfig | null, local: TConfig | null, memory: TConfig | null) => TResolved;
    });
    load(): Promise<void>;
    loadProject(ctx: {
        cwd: string;
        isProjectTrusted(): boolean;
    }): Promise<void>;
    getProjectState(): ProjectState;
    getScopeState(scope: Scope): ProjectState;
    getScopePath(scope: Scope): string | null;
    getConfig(): TResolved;
    getRawConfig(scope: Scope): TConfig | null;
    hasScope(scope: Scope): boolean;
    hasConfig(scope: Scope): boolean;
    getEnabledScopes(): Scope[];
    drainMessages(): string[];
    getVersion(scope?: Scope): number | string;
    save(scope: Scope, config: TConfig): Promise<void>;
    private applyMigrations;
    private resolveMigrationMessage;
    private merge;
    private deepMerge;
    private readFile;
    private writeFile;
}
declare function bindProjectConfig<TConfig extends object, TResolved extends object>(pi: ExtensionAPI, loader: ConfigLoader<TConfig, TResolved>): void;

declare function setNestedValue(obj: object, path: string, value: unknown): void;
declare function getNestedValue(obj: object, path: string): unknown;

type BorderStyle = "square" | "round";
type PanelOptions = {
    title?: string | Component;
    body: Component;
    footer?: Component;
    borderStyle?: (text: string) => string;
    titleStyle?: (text: string) => string;
    border?: BorderStyle;
    padding?: number;
};
declare class Panel implements Component {
    private title?;
    private body;
    private footer?;
    private borderStyleFn;
    private titleStyle;
    private border;
    private padding;
    constructor(options: PanelOptions);
    render(width: number): string[];
    invalidate(): void;
    private renderTopBorder;
    private borderLine;
    private contentLine;
}

type StackOptions = {
    gap?: number;
    separator?: Component;
};
declare class Stack implements Component {
    private children;
    private gap;
    private separator?;
    constructor(options?: StackOptions);
    addChild(component: Component): void;
    removeChild(component: Component): void;
    clear(): void;
    render(width: number): string[];
    invalidate(): void;
}

declare function truncateToWidth(text: string, maxWidth: number, ellipsis?: string, pad?: boolean): string;

type ShellDialect = "posix" | "bash" | "mksh" | "zsh";
type ParseOptions = {
    dialect?: ShellDialect;
    /** If true, keep comments as nodes/tokens in the output. */
    keepComments?: boolean;
    /** If true, do not throw on parse errors; collect them on the result. */
    recoverErrors?: boolean;
};
/** A position in the source. `offset` is 0-indexed bytes; `line`/`col` are 1-indexed. */
type Pos = {
    offset: number;
    line: number;
    col: number;
};
/**
 * All AST nodes carry source positions. They are typed as optional only so
 * fixtures and external code can build nodes ergonomically — the parser
 * always populates both fields.
 */
type Located = {
    pos?: Pos;
    end?: Pos;
};
type Literal = Located & {
    type: "Literal";
    value: string;
};
type SglQuoted = Located & {
    type: "SglQuoted";
    value: string;
};
type DblQuoted = Located & {
    type: "DblQuoted";
    parts: WordPart[];
};
/**
 * Operator inside the `exp` of a ParamExp. Mirrors the set of
 * single/double-character ops supported by Bash and friends.
 *
 *   default/alt: -, :-, +, :+, =, :=, ?, :?
 *   pattern strip: #, ##, %, %%
 *   case mod: ^, ^^, ,, ,,
 *   transformation (Bash 4.4+): @U, @u, @L, @Q, @E, @P, @A, @K, @k, @a
 */
type ParamExpOp = "-" | ":-" | "+" | ":+" | "=" | ":=" | "?" | ":?" | "#" | "##" | "%" | "%%" | "^" | "^^" | "," | ",," | "@U" | "@u" | "@L" | "@Q" | "@E" | "@P" | "@A" | "@K" | "@k" | "@a";
type ParamExpExpansion = {
    op: ParamExpOp;
    word?: Word;
};
type ParamExpSlice = {
    offset: Word;
    length?: Word;
};
type ParamExpReplace = {
    /** True for `${var//pat/with}` (replace every match). */
    all?: boolean;
    /** True for `${var/#pat/with}` (anchor at start). */
    prefix?: boolean;
    /** True for `${var/%pat/with}` (anchor at end). */
    suffix?: boolean;
    orig: Word;
    with?: Word;
};
type ParamExp = Located & {
    type: "ParamExp";
    /** True for the short form `$var`; false for `${var}`. */
    short: boolean;
    /** True for `${!var}` (indirect). */
    excl?: boolean;
    /** True for `${#var}` (string length). */
    length?: boolean;
    param: Literal;
    /** Index inside `[...]`, e.g. `${arr[0]}` or `${arr[@]}`. */
    index?: Word;
    slice?: ParamExpSlice;
    replace?: ParamExpReplace;
    exp?: ParamExpExpansion;
};
type CmdSubst = Located & {
    type: "CmdSubst";
    stmts: Statement[];
};
/** A literal in arithmetic context (numeric or hex/octal). */
type ArithLit = Located & {
    type: "ArithLit";
    value: string;
};
/** Binary arithmetic operator. */
type BinaryArithmOp = "+" | "-" | "*" | "/" | "%" | "**" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||" | "&" | "|" | "^" | "<<" | ">>" | "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "**=" | "&=" | "|=" | "^=" | "<<=" | ">>=" | "," | "?" | ":";
/** Unary arithmetic operator. `post` distinguishes pre- and post-fix `++`/`--`. */
type UnaryArithmOp = "+" | "-" | "!" | "~" | "++" | "--";
type BinaryArithm = Located & {
    type: "BinaryArithm";
    op: BinaryArithmOp;
    x: ArithExpr;
    y: ArithExpr;
};
type UnaryArithm = Located & {
    type: "UnaryArithm";
    op: UnaryArithmOp;
    /** True for postfix `i++`/`i--`. */
    post?: boolean;
    x: ArithExpr;
};
type ParenArithm = Located & {
    type: "ParenArithm";
    x: ArithExpr;
};
/** An arithmetic expression: literal, variable expansion, parens, or operator. */
type ArithExpr = ArithLit | ParamExp | BinaryArithm | UnaryArithm | ParenArithm;
type ArithExp = Located & {
    type: "ArithExp";
    x: ArithExpr;
};
type ProcSubst = Located & {
    type: "ProcSubst";
    op: "<" | ">";
    stmts: Statement[];
};
/**
 * A Bash brace expansion such as `{a,b}` or `{1..5}`. Only present after
 * calling `splitBraces` on a word — the parser does not produce these by
 * default, mirroring mvdan/sh's `SplitBraces`.
 */
type BraceExp = Located & {
    type: "BraceExp";
    elems: Word[];
    /** True for sequences like `{1..5}`; false for lists like `{a,b}`. */
    sequence?: boolean;
};
/** The two-character open of an extended glob pattern. */
type ExtGlobOp = "?(" | "*(" | "+(" | "@(" | "!(";
/**
 * A Bash extended glob like `@(foo|bar)`. The pattern is captured raw —
 * alternations and nested groups are part of the string. Only emitted
 * for Bash/mksh dialects.
 */
type ExtGlob = Located & {
    type: "ExtGlob";
    op: ExtGlobOp;
    pattern: string;
    /**
     * Structural word parsed from {@link pattern}. Set whenever the pattern
     * is not a pure literal (i.e. quotes or expansions are present), so
     * embedded `$(...)` and friends surface as `CmdSubst`/`ProcSubst` nodes.
     * Consumers that only read `pattern` are unaffected.
     */
    word?: Word;
};
/**
 * A Bash ANSI-C quoted string `$'...'`. `value` is the escape-decoded
 * content (Bash §ANSI-C Quoting); `raw` keeps the inner text verbatim.
 */
type AnsiC = Located & {
    type: "AnsiC";
    value: string;
    raw: string;
};
/**
 * A Bash locale translation string `$"..."`. Inner parts follow the
 * double-quoted-string grammar.
 */
type LocaleStr = Located & {
    type: "LocaleStr";
    parts: WordPart[];
};
type WordPart = Literal | SglQuoted | DblQuoted | ParamExp | CmdSubst | ArithExp | ProcSubst | BraceExp | ExtGlob | AnsiC | LocaleStr;
type Word = Located & {
    type: "Word";
    parts: WordPart[];
};
type Assignment = Located & {
    type: "Assignment";
    name: string;
    append?: boolean;
    value?: Word;
    array?: ArrayExpr;
};
type ArrayElem = Located & {
    type: "ArrayElem";
    index?: Word;
    value?: Word;
};
type ArrayExpr = Located & {
    type: "ArrayExpr";
    elems: ArrayElem[];
};
type RedirOp = ">" | "<" | ">>" | ">|" | ">&" | "<&" | "<>" | "&>" | "&>>" | "<<<" | "<<" | "<<-";
type Redirect = Located & {
    type: "Redirect";
    op: RedirOp;
    fd?: string;
    target: Word;
    heredoc?: Word;
};
type SimpleCommand = Located & {
    type: "SimpleCommand";
    words?: Word[];
    assignments?: Assignment[];
    redirects?: Redirect[];
};
type Subshell = Located & {
    type: "Subshell";
    body: Statement[];
    redirects?: Redirect[];
};
type Block = Located & {
    type: "Block";
    body: Statement[];
    redirects?: Redirect[];
};
type IfClause = Located & {
    type: "IfClause";
    cond: Statement[];
    then: Statement[];
    else?: Statement[];
    redirects?: Redirect[];
};
type WhileClause = Located & {
    type: "WhileClause";
    cond: Statement[];
    body: Statement[];
    until?: boolean;
    redirects?: Redirect[];
};
type ForClause = Located & {
    type: "ForClause";
    name: string;
    items?: Word[];
    body: Statement[];
    redirects?: Redirect[];
};
type SelectClause = Located & {
    type: "SelectClause";
    name: string;
    items?: Word[];
    body: Statement[];
    redirects?: Redirect[];
};
type FunctionDecl = Located & {
    type: "FunctionDecl";
    name: string;
    body: Statement[];
    redirects?: Redirect[];
};
type CaseItem = Located & {
    type: "CaseItem";
    patterns: Word[];
    body: Statement[];
};
type CaseClause = Located & {
    type: "CaseClause";
    word: Word;
    items: CaseItem[];
    redirects?: Redirect[];
};
type TimeClause = Located & {
    type: "TimeClause";
    command: Statement;
};
type BinaryTestOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "=~" | "&&" | "||" | "=" | "-ef" | "-nt" | "-ot";
type UnaryTestOp = "!" | "-e" | "-f" | "-d" | "-r" | "-w" | "-x" | "-z" | "-n" | "-s" | "-a" | "-o" | "-S" | "-c" | "-b" | "-p" | "-h" | "-L" | "-N" | "-O" | "-G" | "-u" | "-g" | "-k" | "-t" | "-v" | "-R";
type BinaryTest = Located & {
    type: "BinaryTest";
    op: BinaryTestOp;
    x: TestExpr;
    y: TestExpr;
};
type UnaryTest = Located & {
    type: "UnaryTest";
    op: UnaryTestOp;
    x: TestExpr;
};
type ParenTest = Located & {
    type: "ParenTest";
    x: TestExpr;
};
type TestExpr = BinaryTest | UnaryTest | ParenTest | Word;
type TestClause = Located & {
    type: "TestClause";
    x: TestExpr;
    redirects?: Redirect[];
};
type ArithCmd = Located & {
    type: "ArithCmd";
    x?: ArithExpr;
};
type CoprocClause = Located & {
    type: "CoprocClause";
    name?: string;
    body: Statement;
    redirects?: Redirect[];
};
type DeclClause = Located & {
    type: "DeclClause";
    variant: "declare" | "local" | "export" | "readonly" | "typeset" | "nameref";
    args?: Word[];
    assigns?: Assignment[];
    redirects?: Redirect[];
};
type LetClause = Located & {
    type: "LetClause";
    exprs: Word[];
    redirects?: Redirect[];
};
type CStyleLoop = Located & {
    type: "CStyleLoop";
    init?: ArithExpr;
    cond?: ArithExpr;
    post?: ArithExpr;
    body: Statement[];
    redirects?: Redirect[];
};
type CommentNode = Located & {
    type: "Comment";
    text: string;
};
type Pipeline = Located & {
    type: "Pipeline";
    commands: Statement[];
};
type Logical = Located & {
    type: "Logical";
    op: "and" | "or";
    left: Statement;
    right: Statement;
};
type Command = SimpleCommand | Subshell | Block | IfClause | WhileClause | ForClause | SelectClause | FunctionDecl | CaseClause | TimeClause | TestClause | ArithCmd | CoprocClause | Pipeline | Logical | DeclClause | LetClause | CStyleLoop;
type Statement = Located & {
    type: "Statement";
    command: Command;
    background?: boolean;
    negated?: boolean;
};
type Program = Located & {
    type: "Program";
    body: Statement[];
    comments?: CommentNode[];
};
/** A non-fatal parse error retained when `recoverErrors` is enabled. */
type ParseError = {
    message: string;
    pos: Pos;
};
type ParseResult = {
    ast: Program;
    errors?: ParseError[];
};

declare function parse(source: string, options?: ParseOptions): ParseResult;

export { ConfigLoader, Panel, Stack, bindProjectConfig, getNestedValue, parse, setNestedValue, truncateToWidth };
export type { Command, Migration, ParamExp, Program, Scope, SimpleCommand, Statement, Word, WordPart };
