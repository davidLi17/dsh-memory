/**
 * Claude Code-style persistent memory for DeepSeek Harness.
 *
 * Registers four model-facing tools — memory_save, memory_search,
 * memory_read, memory_list — backed by plain files: one markdown file per
 * memory plus a MEMORY.md index, following the memory architecture Claude
 * Code popularized:
 *
 *   1. MEMORY.md acts as a compact, always-readable index.
 *   2. The index is guarded (200 lines / 25 KB) so memory can never silently
 *      eat the context window; oldest entries fall off the index first.
 *   3. Tool descriptions carry proactive-save guidance, so the model saves
 *      important facts (user preferences, project decisions, key numbers)
 *      without being asked — the behavioral half of "auto memory".
 *   3b. Since v0.2.0 the plugin also injects the memory index into the host
 *      system prompt (ctx.systemPrompt), so every session starts with its
 *      memories already loaded — the Claude Code "wake up with memory"
 *      behavior, not a hope-that-the-model-asks behavior.
 *   4. Storage is pure files: no external server, no embedding provider,
 *      nothing to provision. Search is case-insensitive substring matching,
 *      which is deterministic and dependency-free by design.
 *
 * Storage layout (v3.0 hierarchical; user dir configurable via
 * DSH_MEMORY_USER_DIR, default $DSH_HOME/memory or ~/.dsh/memory;
 * project dir auto-detected at <git-root>/.dsh/memory):
 *
 *   ~/.dsh/memory/MEMORY.md                user index, newest first
 *   ~/.dsh/memory/memories/<date>-<slug>.md one file per user memory
 *   <git-root>/.dsh/memory/MEMORY.md        project index (git-shared)
 *   <git-root>/.dsh/memory/memories/*.md    one file per project memory
 *
 * @module dsh-memory
 */
import { promises as fs, existsSync, readFileSync, statSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { defineTool } from '@deepseek-ai/dsh-tools';
/** Plugin name registered with the Loader. */
export const name = 'dsh-memory';
/** Host services this plugin consumes. Cordis enforces inject: accessing
 * ctx.systemPrompt without declaring it throws "cannot get property without
 * inject" and the whole plugin fails to activate (found via real DSH host
 * debugging; official tool-fs declares ['tools', 'fs', 'systemPrompt']). */
export const inject = ['tools', 'systemPrompt'];
/* ------------------------------------------------------------------ *
 * Guards — the Claude Code memory lesson: an index without a cap is  *
 * a slow leak into the context window.                               *
 * ------------------------------------------------------------------ */
const MAX_INDEX_LINES = 200;
const MAX_INDEX_BYTES = 25 * 1024;
const MAX_MEMORIES = 500;
const MAX_BACKUPS_PER_MEMORY = 10;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_CONTENT_CHARS = 20_000;
/* v3.0 hierarchical scopes:
 *   user    ~/.dsh/memory            cross-project preferences and personal facts
 *   project <git-root>/.dsh/memory   team-shared decisions, committed to git
 * The active project scope is detected from the process cwd by walking up to
 * the nearest .git directory; when absent, only the user scope is used. */
const USER_DIR = process.env.DSH_MEMORY_USER_DIR
    ?? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'memory');
const MAX_WALK_LEVELS = 16; // C8: deep monorepos split buckets at 8 levels
const MARKER_DIR = path.join('.dsh', 'memory');
const VCS_MARKERS = ['.git', '.svn', '.hg'];
/**
 * v0.4 project-scope detection chain. Priority = explicitness, most explicit
 * first; a fused upward walk implements levels 2-3 (own marker beats a VCS
 * root at the same level, anything at a lower level beats anything higher):
 *
 *   1. DSH_MEMORY_PROJECT_DIR env override (user's explicit intent)
 *   2. an existing .dsh/memory marker above (our own past anchor — supports
 *      intentional nested sub-project scopes)
 *   3. a VCS root (.git / .svn / .hg) above (filesystem's project boundary;
 *      anchors SVN/Hg projects correctly on first use)
 *   4. cwd itself (workspace-scoped fallback for VCS-less projects)
 *
 * Guard: $HOME, /, /tmp and /private/tmp never become a project scope —
 * a dotfiles ~/.git must not turn home into one giant shared bucket, and
 * /tmp memories would silently vanish on reboot. When the guard fires the
 * result is "no project scope" (better no isolation than wrong isolation).
 * The host workspaceRegistry refinement runs separately in apply() because
 * it is an async host service.
 */
/** B4: shared guarded-directory predicate — home, ANY filesystem root ('/', 'C:\', …),
 * and the tmp dirs. One copy for every consumer (scope walk, env override,
 * workspace-registry refinement) — divergent copies let platform gaps creep back in. */
function isGuardedDir(p, home) {
    const r = path.resolve(p);
    if (r === home)
        return true;
    if (path.parse(r).root === r)
        return true; // any filesystem root ('/', 'C:\', …) — literal '/tmp' misses drive roots on Windows
    const tmp = path.resolve(os.tmpdir());
    return r === tmp || r === '/tmp' || r === '/private/tmp';
}
export function resolveProjectScope(startDir = process.cwd(), opts = {}) {
    const home = path.resolve(opts.homeDir ?? os.homedir());
    const guarded = (d) => isGuardedDir(d, home);
    const envDir = process.env.DSH_MEMORY_PROJECT_DIR;
    if (envDir !== undefined && envDir.trim() !== '' && path.isAbsolute(envDir) && !guarded(envDir)) {
        return { dir: path.join(path.resolve(envDir), MARKER_DIR), source: 'env' };
    }
    let cur = path.resolve(startDir);
    for (let i = 0; i < MAX_WALK_LEVELS; i++) {
        if (guarded(cur))
            break; // never inspect or cross a guarded directory
        if (existsSync(path.join(cur, MARKER_DIR)))
            return { dir: path.join(cur, MARKER_DIR), source: 'walk' };
        if (VCS_MARKERS.some(m => existsSync(path.join(cur, m))))
            return { dir: path.join(cur, MARKER_DIR), source: 'walk' };
        const parent = path.dirname(cur);
        if (parent === cur)
            break;
        cur = parent;
    }
    const start = path.resolve(startDir);
    return guarded(start) ? { source: 'none' } : { dir: path.join(start, MARKER_DIR), source: 'cwd' };
}
function scopeDir(scope) {
    if (scope === 'user')
        return USER_DIR;
    return PROJECT_DIR;
}
const initialResolution = resolveProjectScope();
let PROJECT_DIR = initialResolution.dir;
let projectDirSource = initialResolution.source;
/**
 * Async level 3.5: when the sync chain had to fall back to cwd (no marker,
 * no VCS), the host workspace registry may still know the real project root
 * the user registered. Best-effort and fully optional — unknown shapes or
 * failures keep the cwd-fallback scope. Runs inside apply() before any tool
 * can execute, so the upgrade lands before the first save anchors a marker
 * in the wrong place.
 */
async function refineWithWorkspaceRegistry(ctx) {
    if (projectDirSource !== 'cwd')
        return;
    const registry = ctx.get?.('workspaceRegistry'); // A3: undeclared-inject property reads throw on lean fibers; ctx.get is the official inject-free read
    if (registry === undefined || typeof registry.list !== 'function')
        return;
    try {
        const entries = await registry.list();
        const cwd = process.cwd();
        let best;
        for (const entry of entries) {
            const e = entry;
            const raw = e.path ?? (typeof e.directory === 'function' ? String(e.directory()) : e.directory); // A4: real Workspace field is `path`; `directory` kept as legacy shape
            if (typeof raw !== 'string' || !path.isAbsolute(raw))
                continue;
            const root = path.resolve(raw);
            const rel = path.relative(root, cwd);
            if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
                if (best === undefined || root.length > best.length)
                    best = root; // deepest ancestor wins
            }
        }
        if (best !== undefined) {
            // B4: the SAME shared guard as the scope walk — a registry-supplied drive
            // root ('E:\') or tmp dir is no more a durable project boundary here
            if (!isGuardedDir(best, path.resolve(os.homedir()))) {
                PROJECT_DIR = path.join(best, MARKER_DIR);
                projectDirSource = 'workspace';
            }
        }
    }
    catch {
        // registry unavailable or shape unknown: keep the cwd-fallback scope
    }
}
const memoryDirOf = (base) => path.join(base, 'memories');
const indexFileOf = (base) => path.join(base, 'MEMORY.md');
const INDEX_HEADER = '# Memory Index (newest first; auto-truncated to 200 lines / 25 KB)\n';
/* ------------------------------------------------------------------ *
 * Storage helpers                                                     *
 * ------------------------------------------------------------------ */
function timestamp(now) {
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
}
function localDate(now) {
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${String(now.getFullYear()).padStart(4, '0')}-${month}-${day}`;
}
function slugify(title) {
    return title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'memory';
}
function normalizeTitle(title) {
    const normalized = title.trim().normalize('NFC').toLowerCase();
    return normalized.replace(/[^\p{L}\p{M}\p{N}\p{S}]+/gu, '-').replace(/^-+|-+$/g, '') || normalized;
}
function parseMemory(text) {
    // Normalize CRLF for hand-edited files while leaving backups byte-for-byte intact.
    return /^---\n([\s\S]*?)\n---\n\n# (.*)\n\n([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
}
/** Slice that never splits a UTF-16 surrogate pair (an emoji would render as \ufffd). */
function safeSlice(s, n) {
    const cut = s.slice(0, n);
    const last = cut.charCodeAt(cut.length - 1);
    return last >= 0xD800 && last <= 0xDBFF ? cut.slice(0, -1) : cut;
}
/** Full-width brackets in free text, so index-line links and the date-anchored path-tag parser stay unambiguous. */
const indexSafe = (s) => s.replace(/\[/g, '\uff3b').replace(/\]/g, '\uff3d');
/** High-confidence credential shapes (C5): key blocks and well-known token prefixes. */
const SECRET_PATTERN = /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{32,}|xox[bap]-[0-9A-Za-z-]{20,}/;
/** A tag must not carry the two characters that structure the index line and the frontmatter. */
const sanitizeTag = (t) => t.replace(/[`,]/g, '').trim();
async function backupMemory(base, id, original) {
    const dir = path.join(base, 'backups', id);
    await fs.mkdir(dir, { recursive: true });
    const name = `${Date.now()}-${randomUUID()}.md`;
    const file = path.join(dir, name);
    await fs.writeFile(file, original, { flag: 'wx' });
    try {
        const previous = (await fs.readdir(dir, { withFileTypes: true }))
            .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== name)
            .map(entry => entry.name)
            .sort();
        // Always keep the backup just written, even when UUIDs break a timestamp tie.
        for (const old of previous.slice(0, Math.max(0, previous.length + 1 - MAX_BACKUPS_PER_MEMORY))) {
            await fs.rm(path.join(dir, old), { force: true });
        }
    }
    catch {
        // The new backup is safe; a later write can retry retention cleanup.
    }
    return file;
}
async function ensureDirs(base) {
    await fs.mkdir(memoryDirOf(base), { recursive: true });
}
/** Parse index body lines, self-healing orphans: a line whose memory file no
 * longer exists (pruned or hand-deleted) drops out of every read path; the
 * next save rewrites the index without it. Unparseable lines are kept — never
 * auto-delete what we cannot parse. */
function parseIndexLines(text, base) {
    const dir = memoryDirOf(base);
    return text.split('\n').filter(line => {
        if (!line.startsWith('- '))
            return false;
        const m = /\(memories\/([^)]+\.md)\)/.exec(line);
        if (m === null)
            return true; // no recognizable link — keep
        return existsSync(path.join(dir, m[1]));
    });
}
async function readIndex(base) {
    try {
        const text = await fs.readFile(indexFileOf(base), 'utf8');
        return parseIndexLines(text, base);
    }
    catch {
        return [];
    }
}
/** Write one scope's index with both guards applied; returns the kept line count. */
async function writeIndexGuarded(base, lines) {
    let kept = lines.slice(0, MAX_INDEX_LINES);
    while (Buffer.byteLength(kept.join('\n'), 'utf8') > MAX_INDEX_BYTES && kept.length > 1) { // bytes, not chars: CJK is 3 bytes/char
        kept = kept.slice(0, kept.length - 1); // drop oldest (last) entries
    }
    await ensureDirs(base);
    // R6 (PR1): single shared atomic-write implementation — file integrity
    // guaranteed; last-writer-wins between concurrent writers is a known
    // limitation (the index cap prunes the damage).
    await atomicWriteFile(indexFileOf(base), INDEX_HEADER + kept.join('\n') + '\n');
    return kept.length;
}
/** Keep at most MAX_MEMORIES memory files per scope; prune oldest (by name sort). */
async function pruneMemories(base) {
    const dir = memoryDirOf(base);
    const files = (await fs.readdir(dir).catch(() => [])).filter(f => f.endsWith('.md')).sort();
    const pruned = [];
    for (const name of files.slice(0, Math.max(0, files.length - MAX_MEMORIES))) {
        const file = path.join(dir, name);
        const id = name.replace(/\.md$/, '');
        const backupFile = await backupMemory(base, id, await fs.readFile(file, 'utf8'));
        await fs.rm(file, { force: true });
        pruned.push({ id, backupFile });
    }
    return pruned;
}
/**
 * Atomic file write (P0 pattern, now shared): sibling tmp + rename, so a crash
 * mid-write can never leave a half-written file. Windows rename over a
 * transiently-open target can EPERM — retried with a short backoff, and the
 * tmp is always cleaned on terminal failure.
 */
async function atomicWriteFile(file, data) {
    const tmp = `${file}.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fs.writeFile(tmp, data, 'utf8');
    for (let attempt = 0;; attempt++) {
        try {
            await fs.rename(tmp, file);
            return;
        }
        catch (e) {
            const code = String(e.code ?? '');
            if (attempt >= 2 || (code !== 'EPERM' && code !== 'EACCES')) {
                await fs.rm(tmp, { force: true }).catch(() => { });
                throw e;
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }
}
const memoryKind = (text) => /^kind: reference$/m.test(text.split('\n---')[0] ?? '') ? 'reference' : 'memory';
const validKind = (value) => value === undefined || value === 'memory' || value === 'reference';
/**
 * Shared save core (P2): the model tool and the panel POST write through the
 * exact same path — dedupe-and-update, guard caps, atomic writes. The base
 * directory is supplied by the caller, so the panel can target any known
 * workspace while the tool keeps using the detected scopes.
 */
async function saveMemoryCore(input) {
    const { scope, base, title, content } = input;
    const tags = (input.tags ?? []).map(sanitizeTag).filter(t => t !== '');
    // C5: lightweight high-confidence secret scan — credential-shaped content
    // is refused at the code level, not only by prompt rule.
    if (SECRET_PATTERN.test(title) || SECRET_PATTERN.test(content)) {
        return { ok: false, error: 'refused: content looks like a credential or private key — never save secrets' };
    }
    try {
        const now = new Date();
        const date = localDate(now);
        await ensureDirs(base);
        const dir = memoryDirOf(base);
        // Stable ids and index lines can outlive title changes or index truncation.
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const occupied = new Set(entries.map(entry => entry.name));
        const titleKey = normalizeTitle(title);
        const matches = [];
        for (const entry of entries) {
            if (!entry.name.endsWith('.md') || (!entry.isFile() && !entry.isSymbolicLink()))
                continue;
            const original = await fs.readFile(path.join(dir, entry.name), 'utf8').catch((error) => {
                if (error.code === 'ENOENT')
                    return ''; // concurrently removed
                throw error;
            });
            const currentTitle = parseMemory(original)?.[2];
            if (currentTitle !== undefined && normalizeTitle(currentTitle) === titleKey) {
                matches.push({ id: entry.name.replace(/\.md$/, ''), original });
            }
        }
        if (matches.length > 1) {
            const ids = matches.map(match => match.id).sort().join(', ');
            return { ok: false, code: 'title_conflict', error: `Multiple memories match the title "${title}": ${ids}. Use memory_update with a specific id.` };
        }
        const existing = matches[0];
        const updated = existing !== undefined;
        const kind = input.kind ?? (existing === undefined ? 'memory' : memoryKind(existing.original));
        const newId = `${timestamp(now)}-${slugify(title)}`;
        let id = existing?.id ?? newId;
        if (!updated) {
            for (let suffix = 2; occupied.has(`${id}.md`); suffix++)
                id = `${newId}-${suffix}`;
        }
        const file = path.join(dir, `${id}.md`);
        let memPath = (input.memPathArg?.trim() ?? '').replace(/[^a-zA-Z0-9\u4e00-\u9fff/_-]+/g, '-').replace(/^-+|-+$/g, '');
        if (memPath === '' && scope === 'project') {
            // v0.11: the path tag follows the CALLING SESSION's cwd when known (the
            // tool passes exec.agent's header cwd; the panel has none and keeps the
            // process default). projRoot derives from the target base itself, so a
            // session-scoped save tags against ITS workspace, not the service anchor.
            const projRoot = path.resolve(base, '..', '..'); // base = <root>/.dsh/memory
            const cwd = input.sessionCwd ?? process.cwd();
            if (cwd.startsWith(projRoot + path.sep))
                memPath = path.relative(projRoot, cwd).split(path.sep).join('/');
        }
        const header = `---\nid: ${id}\nscope: ${scope}\nkind: ${kind}\npath: ${memPath}\nsaved_at: ${now.toISOString()}\ntags: ${tags.join(', ')}\n---\n\n# ${title}\n\n`;
        if (existing !== undefined)
            await backupMemory(base, id, existing.original);
        await atomicWriteFile(file, header + content + '\n');
        const tagSuffix = tags.length ? ` \`${tags.slice(0, 3).join('` `')}\`` : ''; // index line caps at 3 tags — it injects every turn; full tags stay in frontmatter for search
        const pathTag = memPath !== '' ? ` [${memPath}]` : '';
        const indexLine = `- [${indexSafe(title)}](memories/${id}.md) — ${indexSafe(safeSlice(content.split('\n')[0] ?? '', 80))} (${date})${pathTag}${tagSuffix}`;
        const lines = (await readIndex(base)).filter(l => !l.includes(`(memories/${id}.md)`));
        if (kind === 'memory')
            lines.unshift(indexLine);
        const kept = await writeIndexGuarded(base, lines);
        const prunedItems = updated ? [] : await pruneMemories(base);
        if (scope === 'project')
            void recordSessionWorkspace(path.resolve(base, '..', '..')); // panel enumeration sees this workspace next refresh
        return {
            ok: true, saved: true, id, scope, kind, file, updated, indexEntries: kept, prunedMemories: prunedItems.length, prunedItems,
            notice: `${updated ? `Updated existing ${scope} memory ${id}` : `Saved 1 ${scope} memory`} (${scope === 'project' ? 'team-shared, commit it to git' : 'personal, cross-project'}). Index now lists ${kept} entries.`,
        };
    }
    catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}
/**
 * Record the active project root in the user-scope workspace ledger so the
 * panel can enumerate workspaces without any host service. Best-effort and
 * silent: a failed ledger write never blocks activation.
 */
async function recordWorkspace() {
    if (PROJECT_DIR === undefined || projectDirSource === 'cwd')
        return; // cwd fallback is not a durable project boundary — never ledger it
    const root = path.resolve(PROJECT_DIR, '..', '..');
    const file = path.join(USER_DIR, 'workspaces.json');
    let parsed = [];
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8')).workspaces;
    }
    catch { /* absent/corrupt → fresh */ }
    const list = (Array.isArray(parsed) ? parsed : []).filter((w) => typeof w === 'string' && path.isAbsolute(w));
    if (list.includes(root))
        return;
    list.unshift(root);
    await atomicWriteFile(file, JSON.stringify({ workspaces: list.slice(0, 50) }, null, 2) + '\n').catch(() => { });
}
/**
 * Every workspace the panel may show or write: the host workspace registry
 * (authoritative, when the service exists) union the user-scope ledger
 * (self-contained fallback). Both best-effort; unknown shapes are skipped.
 */
async function knownWorkspaces(ctx) {
    const roots = new Set();
    const titles = new Map();
    try {
        const registry = ctx.get?.('workspaceRegistry'); // A3: undeclared-inject property reads throw on lean fibers; ctx.get is the official inject-free read
        if (registry !== undefined && typeof registry.list === 'function') {
            for (const entry of await registry.list()) {
                const e = entry;
                const raw = e.path ?? (typeof e.directory === 'function' ? String(e.directory()) : e.directory); // A4
                if (typeof raw === 'string' && path.isAbsolute(raw)) {
                    const resolved = path.resolve(raw);
                    roots.add(resolved);
                    // F5: the GUI renames a workspace's TITLE (the path never rewrites —
                    // host Workspace contract); the panel must display it, falling back
                    // to the basename for registry entries without a usable title and
                    // for ledger-only workspaces.
                    if (typeof e.title === 'string' && e.title.trim() !== '')
                        titles.set(resolved, e.title.trim());
                }
            }
        }
    }
    catch { /* best-effort */ }
    try {
        const ledger = JSON.parse(readFileSync(path.join(USER_DIR, 'workspaces.json'), 'utf8')).workspaces;
        for (const w of Array.isArray(ledger) ? ledger : []) {
            if (typeof w === 'string' && path.isAbsolute(w))
                roots.add(path.resolve(w));
        }
    }
    catch { /* absent → skip */ }
    return { roots: [...roots], titles };
}
function panelReply(response) {
    return (status, body) => {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify(body));
    };
}
/** Shared body reader (PR1): size-capped, JSON-parsed; replies and returns undefined on failure. */
async function readPanelBody(request, maxBytes, reply) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBytes) {
            reply(413, { ok: false, error: 'body too large' });
            return undefined;
        }
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    catch (e) {
        reply(400, { ok: false, error: String(e?.message ?? e) });
        return undefined;
    }
}
/** Shared id validation (PR1): strips a .md suffix, enforces the slug charset — no path traversal. */
function panelIdOf(body, reply) {
    const id = String(body.id ?? '').replace(/\.md$/, '');
    if (!/^[a-zA-Z0-9\u4e00-\u9fff_-]+$/.test(id)) {
        reply(400, { ok: false, error: 'invalid id' });
        return undefined;
    }
    return id;
}
/**
 * Shared scope→base resolution (PR1): user / project-with-known-workspace /
 * project-anchor. Always replies on failure, so callers can treat undefined
 * as "handled".
 */
async function resolvePanelBase(ctx, body, reply) {
    if (body.scope === 'user') {
        const b = scopeDir('user');
        if (b === undefined) {
            reply(400, { ok: false, error: 'target scope unavailable' });
            return undefined;
        }
        return b;
    }
    if (body.scope === 'project') {
        if (body.workspace !== undefined) {
            const root = path.resolve(String(body.workspace));
            if (!(await knownWorkspaces(ctx)).roots.includes(root)) {
                reply(400, { ok: false, error: 'unknown workspace' });
                return undefined;
            }
            return path.join(root, '.dsh', 'memory');
        }
        if (PROJECT_DIR === undefined) {
            reply(400, { ok: false, error: 'target scope unavailable' });
            return undefined;
        }
        return PROJECT_DIR;
    }
    reply(400, { ok: false, error: 'scope must be "user" or "project"' });
    return undefined;
}
async function handlePanelSave(ctx, request, response) {
    const reply = panelReply(response);
    try {
        const body = await readPanelBody(request, 1000000, reply);
        if (body === undefined)
            return;
        const title = safeSlice(String(body.title ?? '').trim(), 60);
        const content = safeSlice(String(body.content ?? '').trim(), MAX_CONTENT_CHARS);
        const tags = (Array.isArray(body.tags) ? body.tags : []).filter((t) => typeof t === 'string').slice(0, 10);
        if (!validKind(body.kind)) {
            reply(400, { ok: false, error: 'kind must be memory or reference' });
            return;
        }
        if (title === '' || content === '') {
            reply(400, { ok: false, error: 'title and content must be non-empty' });
            return;
        }
        const base = await resolvePanelBase(ctx, body, reply);
        if (base === undefined)
            return;
        const r = await saveMemoryCore({ scope: body.scope, kind: body.kind, base, title, content, tags, sessionCwd: '', memPathArg: typeof body.path === 'string' ? body.path : undefined }); // C1: panel saves are root-level unless an explicit path tag is given — never fall back to the process cwd
        if (!r.ok) {
            reply(r.code === 'title_conflict' ? 409 : 500, r);
            return;
        }
        reply(200, r);
    }
    catch (e) {
        reply(400, { ok: false, error: String(e?.message ?? e) });
    }
}
/**
 * Panel delete endpoint (P2.1): { scope, workspace?, id }. Deletes one memory
 * file and drops its index line. The id is validated against a strict slug
 * charset (no separators, no dots) so the browser can never traverse paths;
 * the workspace guard mirrors the save endpoint.
 */
async function handlePanelDelete(ctx, request, response) {
    const reply = panelReply(response);
    try {
        const body = await readPanelBody(request, 10000, reply);
        if (body === undefined)
            return;
        const id = panelIdOf(body, reply);
        if (id === undefined)
            return;
        const base = await resolvePanelBase(ctx, body, reply);
        if (base === undefined)
            return;
        const file = path.join(memoryDirOf(base), `${id}.md`);
        if (!existsSync(file)) {
            reply(404, { ok: false, error: 'memory not found' });
            return;
        }
        await fs.rm(file, { force: true });
        const lines = (await readIndex(base)).filter(l => !l.includes(`(memories/${id}.md)`));
        const kept = await writeIndexGuarded(base, lines);
        reply(200, { ok: true, deleted: id, indexEntries: kept });
    }
    catch (e) {
        reply(400, { ok: false, error: String(e?.message ?? e) });
    }
}
/**
 * Panel update endpoint (P2.2): { scope, workspace?, id, title?, content?, tags? }.
 * Rewrites one memory in place — same file (stable id), refreshed saved_at,
 * rebuilt index line. Only the given fields change; path tag and file name stay.
 */
async function handlePanelUpdate(ctx, request, response) {
    const reply = panelReply(response);
    try {
        const body = await readPanelBody(request, 1000000, reply);
        if (body !== undefined)
            await updateMemoryCore(body, reply, (body, reply) => resolvePanelBase(ctx, body, reply));
    }
    catch (e) {
        reply(400, { ok: false, error: String(e?.message ?? e) });
    }
}
async function updateMemoryCore(body, reply, resolveBase) {
    try {
        const rawId = panelIdOf(body, reply);
        if (rawId === undefined)
            return;
        const title = body.title === undefined ? undefined : safeSlice(String(body.title).trim(), 60);
        const content = body.content === undefined ? undefined : safeSlice(String(body.content).trim(), MAX_CONTENT_CHARS);
        const tags = Array.isArray(body.tags) ? body.tags.filter((t) => typeof t === 'string').slice(0, 10) : undefined;
        if (title === '') {
            reply(400, { ok: false, error: 'title must be non-empty' });
            return;
        }
        if (content === '') {
            reply(400, { ok: false, error: 'content must be non-empty' });
            return;
        }
        if (!validKind(body.kind)) {
            reply(400, { ok: false, error: 'kind must be memory or reference' });
            return;
        }
        const pathArg = typeof body.path === 'string' ? body.path.trim().replace(/[^a-zA-Z0-9\u4e00-\u9fff/_-]+/g, '-').replace(/^-+|-+$/g, '') : undefined;
        const base = await resolveBase(body, reply);
        if (base === undefined)
            return;
        const file = path.join(memoryDirOf(base), `${rawId}.md`);
        if (!existsSync(file)) {
            reply(404, { ok: false, error: 'memory not found' });
            return;
        }
        const original = await fs.readFile(file, 'utf8');
        const fm = parseMemory(original);
        if (fm === null) {
            reply(422, { ok: false, error: 'unrecognized memory file format' });
            return;
        }
        const targetScope = body.targetScope ?? body.scope;
        if (targetScope === 'project' && body.scope !== 'project' && typeof body.targetWorkspace !== 'string') {
            reply(400, { ok: false, error: 'choose a target project workspace before moving' });
            return;
        }
        const targetBase = await resolveBase({ scope: targetScope, workspace: body.targetWorkspace ?? (targetScope === body.scope ? body.workspace : undefined) }, reply);
        if (targetBase === undefined)
            return;
        const moving = targetBase !== base;
        const oldPath = pathArg ?? (moving ? '' : (/^path: (.*)$/m.exec(fm[1])?.[1] ?? ''));
        const targetFile = path.join(memoryDirOf(targetBase), `${rawId}.md`);
        if (moving && existsSync(targetFile)) {
            reply(409, { ok: false, error: 'target memory already exists; nothing moved' });
            return;
        }
        const kind = body.kind ?? memoryKind(original);
        const targetScopeName = String(targetScope);
        const newTitle = title ?? fm[2];
        if (moving && scopeStats(targetBase).entries.some(e => slugify(String(e.title)) === slugify(newTitle))) {
            reply(409, { ok: false, error: 'target already contains this title; nothing moved' });
            return;
        }
        const newContent = content ?? fm[3];
        const newTags = (tags ?? (/^tags: (.*)$/m.exec(fm[1])?.[1] ?? '').split(',').map(s => s.trim()).filter(s => s !== '')).map(sanitizeTag).filter(t => t !== '');
        // C5: the SAME secret scan as the save path — update must not be the bypass
        if (SECRET_PATTERN.test(newTitle) || SECRET_PATTERN.test(newContent)) {
            reply(400, { ok: false, error: 'refused: content looks like a credential or private key — never save secrets' });
            return;
        }
        const now = new Date();
        const date = localDate(now);
        const header = `---\nid: ${rawId}\nscope: ${targetScopeName}\nkind: ${kind}\npath: ${oldPath}\nsaved_at: ${now.toISOString()}\ntags: ${newTags.join(', ')}\n---\n\n# ${newTitle}\n\n`;
        const backupFile = await backupMemory(base, rawId, original);
        await ensureDirs(targetBase);
        if (moving)
            await fs.writeFile(targetFile, header + newContent + '\n', { flag: 'wx' });
        else
            await atomicWriteFile(file, header + newContent + '\n');
        const tagSuffix = newTags.length ? ` \`${newTags.slice(0, 3).join('` `')}\`` : '';
        const pathTag = oldPath !== '' ? ` [${oldPath}]` : '';
        const indexLine = `- [${indexSafe(newTitle)}](memories/${rawId}.md) — ${indexSafe(safeSlice(newContent.split('\n')[0] ?? '', 80))} (${date})${pathTag}${tagSuffix}`;
        const lines = (await readIndex(targetBase)).filter(l => !l.includes(`(memories/${rawId}.md)`));
        if (kind === 'memory')
            lines.unshift(indexLine);
        const kept = await writeIndexGuarded(targetBase, lines);
        if (moving) {
            await writeIndexGuarded(base, (await readIndex(base)).filter(l => !l.includes(`(memories/${rawId}.md)`)));
            await fs.rm(file);
            if (targetScope === 'project')
                await recordSessionWorkspace(path.resolve(targetBase, '..', '..'));
        }
        reply(200, { ok: true, updated: rawId, title: newTitle, scope: targetScope, kind, backup_file: backupFile, indexEntries: kept });
    }
    catch (e) {
        reply(400, { ok: false, error: String(e?.message ?? e) });
    }
}
/** Ledger a workspace root a session actually SAVED into (v0.11.1): the save
 * itself is the strongest "this workspace is real" evidence, so unlike the
 * boot-time recordWorkspace there is no cwd-source guard. Fire-and-forget. */
async function recordSessionWorkspace(root) {
    try {
        const file = path.join(USER_DIR, 'workspaces.json');
        let parsed = [];
        try {
            parsed = JSON.parse(readFileSync(file, 'utf8')).workspaces;
        }
        catch { /* fresh */ }
        const list = (Array.isArray(parsed) ? parsed : []).filter((w) => typeof w === 'string' && path.isAbsolute(w));
        if (list.includes(root))
            return;
        list.unshift(root);
        await atomicWriteFile(file, JSON.stringify({ workspaces: list.slice(0, 50) }, null, 2) + '\n');
    }
    catch { /* best-effort: a failed ledger write never blocks the save */ }
}
/**
 * v0.11.1: project-scope buckets a tool should touch for THIS call — the
 * calling session's workspace first (exec.agent, when the agent loop set it),
 * service-anchor bucket only when the call has no session cwd. A known
 * session must never retrieve a different project's anchor memories.
 */
function projectBasesFor(ctx, exec) {
    const bases = [];
    const agent = exec?.agent;
    // retrieval tools must follow the SAME effective cwd as injection and
    // memory_save — workingDirectory first, frozen header.cwd as fallback —
    // or a cross-workspace cd saves into the new bucket but keeps searching
    // the old one.
    const sessionCwd = workingDirectoryCwd(ctx, agent) ?? sessionCwdOfAgent(agent);
    const sessionBase = sessionCwd === undefined ? undefined : projectBaseFor(sessionCwd);
    const anchorBase = scopeDir('project');
    if (sessionCwd !== undefined)
        return sessionBase === undefined ? [] : [sessionBase];
    if (anchorBase !== undefined)
        bases.push(anchorBase);
    return bases;
}
const nestedScopesCache = new Map();
const NESTED_SCOPES_TTL_MS = 5_000;
/**
 * Discover manually-created nested memory scopes (PR5/C12): restricted BFS
 * from each known workspace root — depth-capped, skipping vendor dirs, now
 * ASYNC (the panel GET never blocks the event loop) behind a 5s TTL cache
 * (the client re-fetches after every save; the walk only reruns on expiry).
 */
async function findNestedScopes(root, maxDepth = 3) {
    const cached = nestedScopesCache.get(root);
    if (cached !== undefined && Date.now() - cached.at < NESTED_SCOPES_TTL_MS)
        return cached.value;
    const SKIP = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', 'coverage', '.turbo', 'target', 'vendor']);
    const found = [];
    let level = [root];
    const seen = new Set([root]);
    for (let depth = 0; depth < maxDepth && level.length > 0; depth++) {
        const next = [];
        for (const dir of level) {
            let entries = [];
            try {
                entries = await fs.readdir(dir, { withFileTypes: true });
            }
            catch {
                continue;
            }
            for (const entry of entries) {
                if (!entry.isDirectory())
                    continue;
                if (SKIP.has(entry.name) || entry.name.startsWith('.') && entry.name !== '.dsh')
                    continue;
                const child = path.join(dir, entry.name);
                if (seen.has(child))
                    continue;
                seen.add(child);
                if (existsSync(path.join(child, '.dsh', 'memory'))) {
                    found.push(child);
                    continue;
                } // nested scope: don't descend further
                next.push(child);
            }
        }
        level = next;
    }
    if (nestedScopesCache.size > 50)
        nestedScopesCache.clear();
    nestedScopesCache.set(root, { at: Date.now(), value: found });
    return found;
}
/**
 * Panel read endpoint (P2.2): { scope, workspace?, id } → full memory text
 * for the edit form. The panel list only carries index-line excerpts; the
 * original content is fetched on demand, one memory at a time.
 */
async function handlePanelRead(ctx, request, response) {
    const reply = panelReply(response);
    try {
        const body = await readPanelBody(request, 10000, reply);
        if (body === undefined)
            return;
        const id = panelIdOf(body, reply);
        if (id === undefined)
            return;
        const base = await resolvePanelBase(ctx, body, reply);
        if (base === undefined)
            return;
        const file = path.join(memoryDirOf(base), `${id}.md`);
        if (!existsSync(file)) {
            reply(404, { ok: false, error: 'memory not found' });
            return;
        }
        const text = await fs.readFile(file, 'utf8');
        const fm = parseMemory(text);
        if (fm === null) {
            reply(422, { ok: false, error: 'unrecognized memory file format' });
            return;
        }
        const memPath = /^path: (.*)$/m.exec(fm[1])?.[1] ?? '';
        const tags = (/^tags: (.*)$/m.exec(fm[1])?.[1] ?? '').split(',').map(s => s.trim()).filter(s => s !== '');
        reply(200, { ok: true, id, kind: memoryKind(text), title: fm[2], content: fm[3].replace(/\n$/, ''), path: memPath, tags }); // strip the storage-format trailing newline
    }
    catch (e) {
        reply(400, { ok: false, error: String(e?.message ?? e) });
    }
}
function excerpt(text, query, radius = 60) {
    const at = text.toLowerCase().indexOf(query.toLowerCase());
    if (at < 0)
        return text.slice(0, radius * 2).trim();
    const start = Math.max(0, at - radius);
    return (start > 0 ? '…' : '') + text.slice(start, at + query.length + radius).trim() + (at + query.length + radius < text.length ? '…' : '');
}
const SAVE_DESCRIPTION = [
    'Save a durable memory or on-demand reference across sessions. For kind=memory the bar is: would this still matter a month from now? If unsure, skip it or ask the user first — memory noise costs more than memory gaps.',
    'For historical records, session IDs, logs and detailed procedures choose kind=reference; these remain searchable without entering the standing prompt. ',
    'SAVE: durable user preferences, habits, corrections; project decisions AND their rationale; conventions that outlive the task; lessons from a CONCLUDED investigation.',
    'DO NOT save as standing memory: mid-investigation progress or state that will change ("currently broken/unfixed" is not a memory — save the conclusion once the task settles); anything derivable from the repo or git history; one-off task details; secrets (refuse and say so).',
    'For kind=memory write style: an entry is an INSTRUCTION for a future agent, not a report — imperative and self-contained in 2-5 sentences ("use X; never Y because Z"); the title is a short directive, not a full sentence (the title becomes the injected index line — a sentence-length title wastes every future prompt); at most 3 tags — memory_search matches content, not tag count.',
    'Rules: (1) save at conclusions, never while still working; (2) one topic = one memory — the same feature/bug/investigation stays one entry; the dated index lines in your prompt show what already exists: check them and update in place instead of near-duplicating; (3) a session typically ends with zero to two new or updated memories; (4) scope: personal cross-project preferences → "user"; project decisions → "project" (team-shared, committed to git).',
].join(' ');
const SEARCH_DESCRIPTION = 'Search saved memories by keyword (case-insensitive substring match across titles, tags, and content). Call this when prior context, user preferences, or earlier decisions may be relevant to the current task — before re-asking the user.';
/**
 * Panel-endpoint origin gate (A1): the host does no auth on plugin routes
 * (gzip -> pathname -> handler), and the panel has no CORS headers — a
 * text/plain cross-site POST is a simple request, no preflight, so a hostile
 * page could blind-write memories that inject into the next session's system
 * prompt. Modern browsers are stopped by Sec-Fetch-Site + Origin-vs-Host;
 * DNS rebinding is stopped by the Host allow-list (localhost variants or a
 * bare IP — LAN access stays legal). Local clients without these headers pass.
 * Method policing also lives here (N3): each route declares its expected
 * method; an absent method (bare local client) passes like absent headers.
 */
function isTrustedPanelRequest(request, expectedMethod) {
    if (expectedMethod !== undefined && request.method !== undefined && request.method !== expectedMethod)
        return false;
    const h = request.headers ?? {};
    const site = h['sec-fetch-site'];
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none')
        return false;
    const origin = h.origin;
    if (typeof origin === 'string') {
        try {
            if (new URL(origin).host !== h.host)
                return false;
        }
        catch {
            return false;
        }
    }
    const host = h.host;
    if (host !== undefined
        && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
        && !/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(host)
        && !/^\[[0-9a-f:]+\](:\d+)?$/i.test(host))
        return false;
    return true;
}
function refuseCrossOrigin(response) {
    response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ ok: false, error: 'cross-origin request refused' }));
}
/** Parse one index line into a panel entry (tolerant: unparseable lines degrade, never throw). */
function parseEntryLine(line) {
    const m = /^- \[([^\]]*)\]\(memories\/([^)]+)\) — (.*)$/.exec(line);
    if (m === null)
        return { title: line.slice(2, 62), date: '', path: '', tags: [], excerpt: '' };
    const rest = m[3];
    const dateM = /\((\d{4}-\d{2}-\d{2})\)/.exec(rest);
    const pathM = /\) \[([^\]]+)\]/.exec(rest);
    const tags = [...rest.matchAll(/`([^`]+)`/g)].map(t => t[1]);
    const excerpt = rest.split(' (')[0].slice(0, 100);
    return { kind: 'memory', id: m[2], title: m[1], date: dateM?.[1] ?? '', path: pathM?.[1] ?? '', tags, excerpt };
}
/** Per-scope stats + entries snapshot (sync; panel GET). */
function scopeStats(base) {
    let lines = [];
    try {
        lines = parseIndexLines(readFileSync(indexFileOf(base), 'utf8'), base);
    }
    catch {
        lines = [];
    } // orphan-filtered
    let indexBytes = 0;
    try {
        indexBytes = statSync(indexFileOf(base)).size;
    }
    catch {
        indexBytes = 0;
    }
    let memoryFiles = 0;
    try {
        memoryFiles = readdirSync(memoryDirOf(base)).filter(f => f.endsWith('.md')).length;
    }
    catch {
        memoryFiles = 0;
    }
    // B5: memories beyond the index cap (or orphaned by hand edits) stay
    // invisible to the panel even though search/read can still find them —
    // surface them as unindexed entries so the panel can edit/delete them too.
    const indexedFiles = new Set(lines.map(l => /\(memories\/([^)]+)\)/.exec(l)?.[1]).filter((x) => x !== undefined));
    const entries = lines.map(parseEntryLine);
    let memFiles = [];
    try {
        memFiles = readdirSync(memoryDirOf(base)).filter(f => f.endsWith('.md'));
    }
    catch { /* none */ }
    for (const f of memFiles) {
        if (indexedFiles.has(f))
            continue;
        try {
            const text = readFileSync(path.join(memoryDirOf(base), f), 'utf8');
            const fm = parseMemory(text);
            const savedAt = /^saved_at: (.*)$/m.exec(fm?.[1] ?? '')?.[1] ?? '';
            const savedAtDate = new Date(savedAt);
            entries.push({
                id: f.replace(/\.md$/, ''),
                title: fm?.[2] ?? f.replace(/\.md$/, ''),
                date: savedAt.length > 10 && Number.isFinite(savedAtDate.getTime()) ? localDate(savedAtDate) : savedAt.slice(0, 10),
                path: /^path: (.*)$/m.exec(fm?.[1] ?? '')?.[1] ?? '',
                tags: (/^tags: (.*)$/m.exec(fm?.[1] ?? '')?.[1] ?? '').split(',').map(s => s.trim()).filter(s => s !== ''),
                excerpt: (fm?.[3] ?? '').split('\n')[0]?.slice(0, 100) ?? '',
                kind: memoryKind(text),
                unindexed: true,
            });
        }
        catch { /* unreadable file stays hidden */ }
    }
    return {
        stats: {
            entries: lines.length, maxEntries: MAX_INDEX_LINES,
            indexBytes, maxBytes: MAX_INDEX_BYTES,
            memoryFiles, maxMemories: MAX_MEMORIES,
        },
        entries,
    };
}
/**
 * Assemble the panel payload (P2): the user scope plus one expandable group
 * per known workspace (host registry union the user-scope ledger). Workspaces
 * without a .dsh/memory directory — nothing ever saved there — are skipped;
 * the current workspace sorts first and is marked current.
 */
async function buildPanelPayload(ctx) {
    const scopes = {};
    const userBase = scopeDir('user');
    if (userBase === undefined) {
        scopes.user = { available: false };
    }
    else {
        const s = scopeStats(userBase);
        scopes.user = { available: true, stats: s.stats, entries: s.entries };
    }
    const currentRoot = PROJECT_DIR === undefined ? undefined : path.resolve(PROJECT_DIR, '..', '..');
    const workspaces = await knownWorkspaces(ctx);
    const { roots, titles } = workspaces;
    const ordered = currentRoot !== undefined ? [currentRoot, ...roots.filter(w => w !== currentRoot)] : roots;
    const seen = new Set();
    const projects = [];
    for (const root of ordered) {
        if (seen.has(root))
            continue;
        seen.add(root);
        // Empty-state visibility (v0.11.2): a workspace whose directory exists
        // shows even with zero memories — the empty group is where the user adds
        // the first one. Only a workspace whose directory is GONE is filtered.
        if (!existsSync(root))
            continue;
        const base = path.join(root, '.dsh', 'memory');
        const s = scopeStats(base); // no .dsh/memory yet → all-zero stats + empty entries
        projects.push({ root, name: titles.get(root) ?? (path.basename(root) || root), serviceAnchor: root === currentRoot, stats: s.stats, entries: s.entries });
    }
    // nested scopes: a sub-folder .dsh/memory may be discoverable from several
    // roots (e.g. the cwd-fallback current root and its real parent workspace);
    // name each after the CLOSEST parent — the shortest relative path wins.
    const nestedNames = new Map();
    for (const root of ordered) {
        for (const nested of await findNestedScopes(root)) {
            const rel = path.relative(root, nested) || path.basename(nested);
            const existing = nestedNames.get(nested);
            if (existing === undefined || rel.length < existing.length)
                nestedNames.set(nested, rel);
        }
    }
    for (const [nestedRoot, name] of nestedNames) {
        if (seen.has(nestedRoot))
            continue;
        seen.add(nestedRoot);
        const s = scopeStats(path.join(nestedRoot, '.dsh', 'memory'));
        projects.push({ root: nestedRoot, name, nested: true, serviceAnchor: nestedRoot === currentRoot, stats: s.stats, entries: s.entries });
    }
    scopes.projects = projects;
    return { scopes };
}
function simpleError(code, message) {
    return { code, message };
}
/**
 * The canonical session-carrying path on an agent instance, mirroring how the
 * official agent loop itself reads it:
 * ctx.systemPrompt.variable("cwd", (context) => context.agent?.session.header.cwd)
 * (dsh-agent-loop, assembleContextFor sets { agent, scope: agent }).
 */
function sessionCwdOfAgent(agent) {
    if (agent === null || typeof agent !== 'object')
        return undefined;
    const session = agent.session;
    if (session === null || typeof session !== 'object')
        return undefined;
    const header = session.header;
    if (header === null || typeof header !== 'object')
        return undefined;
    const cwd = header.cwd;
    return typeof cwd === 'string' && path.isAbsolute(cwd) && cwd.length > 1 ? cwd : undefined;
}
/**
 * v0.11 session-scoped injection: duck-probe the session's working directory
 * off the opaque scope key. Host internals are not exported, so several
 * plausible shapes are accepted (agent cwd / meta.cwd / session.{cwd,meta.cwd}
 * / workspace.path); an absolute existing-style string wins. Returns undefined
 * when the key carries nothing readable — callers then keep the legacy
 * process-cwd behavior (correct for single-workspace hosts).
 */
function extractSessionCwd(scope) {
    if (scope === null || typeof scope !== 'object')
        return undefined;
    const s = scope;
    const meta = typeof s.meta === 'object' && s.meta !== null ? s.meta : undefined;
    const session = typeof s.session === 'object' && s.session !== null ? s.session : undefined;
    const sessionMeta = session !== undefined && typeof session.meta === 'object' && session.meta !== null ? session.meta : undefined;
    const workspace = typeof s.workspace === 'object' && s.workspace !== null ? s.workspace : undefined;
    for (const raw of [s.cwd, meta?.cwd, session?.cwd, sessionMeta?.cwd, workspace?.path]) {
        if (typeof raw === 'string' && path.isAbsolute(raw) && raw.length > 1)
            return raw;
    }
    return undefined;
}
/** Per-session project-base cache: text() re-evaluates every agent step, and
 * the upward root walk is pure filesystem — memoize by session cwd. */
const sessionProjectBaseCache = new Map();
function projectBaseFor(cwd) {
    const cached = sessionProjectBaseCache.get(cwd);
    if (cached !== undefined || sessionProjectBaseCache.has(cwd))
        return cached;
    const base = resolveProjectScope(cwd).dir; // resolveProjectScope already returns <root>/.dsh/memory
    if (sessionProjectBaseCache.size > 100)
        sessionProjectBaseCache.clear();
    sessionProjectBaseCache.set(cwd, base);
    return base;
}
/* ------------------------------------------------------------------ *
 * v0.13 CLAUDE.md-style touch activation (read/write-triggered tags)  *
 * ------------------------------------------------------------------ */
const TOUCHED_DIRS_KEY = 'dsh-memory:touched-dirs';
const TOUCHED_DIRS_CAP = 200;
/**
 * Model tool → the argument naming a filesystem location it touches.
 * Verified against the official tool sources: tool-fs read/edit/write take
 * `file_path`; tool-fs-search grep/glob take `path`; shell bash/pwsh take
 * `workdir`.
 */
const TOUCH_TOOL_ARGS = {
    read: 'file_path', edit: 'file_path', write: 'file_path',
    grep: 'path', glob: 'path',
    bash: 'workdir', pwsh: 'workdir',
};
/**
 * Plain-JSON validator for the touched-dirs state. The projection registry
 * erases schemas to `{ parse(value) }` (its ErasedDefinition) and calls it
 * only when seeding from the persisted cache — this is the zero-dependency
 * equivalent of `z.array(z.union([z.string(), z.object({ cd: z.string() })]))`.
 * Items: a touch string, a legacy {cd} marker, or a host-owned workspace
 * marker {cd, workspaceRoot: true}, recording one working-directory
 * hop. Pure-string states (the v1 shape) parse unchanged — that IS the
 * shape compatibility; persisted older-version rows are discarded by the
 * registry on the version bump and refolded from the session log.
 */
const isTouchedDirsItem = (x) => (typeof x === 'string' && x !== '')
    || (typeof x === 'object' && x !== null && typeof x.cd === 'string' && x.cd !== ''
        && (!Object.hasOwn(x, 'workspaceRoot') || x.workspaceRoot === true));
const touchedDirsSchema = {
    parse(value) {
        if (!Array.isArray(value) || !value.every(isTouchedDirsItem))
            throw new Error('touched-dirs state must be (string | {cd})[]');
        return value;
    },
};
/** Legacy flat working-directory calls use `cd` (omitted = read-only).
 * Official event envelopes instead record the committed directory change. */
const CD_TOOL = 'working_directory';
/**
 * Pure fold for TOUCHED_DIRS_KEY (v2, P1/P2 fix): touch tools append their
 * argument RAW — a relative path cannot be resolved here (the fold sees no
 * cwd), so working_directory calls are recorded as {cd} markers letting the
 * injection side REPLAY the cursor each touch was made under. Resolving
 * relatives against the assembly-time cwd instead would drop tags after a
 * cd back (P1) and leak tags into never-touched areas after a cd forward
 * (P2). Returns the SAME state reference when an event adds nothing — the
 * registry skips all downstream work on `Object.is`.
 * The state rides the session event log (via sessionProjections), so it
 * survives session resume and clears for fresh sessions — exactly the
 * CLAUDE.md semantics we want.
 */
function foldTouchedDirs(state, event) {
    const cur = state;
    const e = event;
    if (e === null || e === undefined)
        return cur;
    const committed = e.data !== null && typeof e.data === 'object';
    const payload = (committed ? e.data : e);
    // Official Session events wrap data and retain raw JSON arguments. Only a
    // committed directory change may move that log's cursor: a requested cd can
    // fail, and replaying both a relative request and its commit would double it.
    if (e.type === 'working-directory/change' || e.type === 'workspace-root/change') {
        const cwd = payload.cwd;
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd))
            return cur;
        if (e.type === 'workspace-root/change')
            return committed ? pushTouchedCapped(cur, { cd: cwd, workspaceRoot: true }) : cur;
        return pushTouchedCapped(cur, { cd: cwd });
    }
    if (e.type !== 'tool/call')
        return cur;
    if (committed && payload.name === CD_TOOL)
        return cur;
    if (payload.name !== CD_TOOL && (typeof payload.name !== 'string' || TOUCH_TOOL_ARGS[payload.name] === undefined))
        return cur;
    let args = payload.arguments;
    if (typeof args === 'string') {
        try {
            args = JSON.parse(args);
        }
        catch {
            return cur;
        }
    }
    const argOf = (name) => args !== null && typeof args === 'object' && !Array.isArray(args) ? args[name] : undefined;
    if (payload.name === CD_TOOL) {
        const cd = argOf('cd');
        if (typeof cd !== 'string' || cd.trim() === '')
            return cur; // read-mode call: the cursor does not move
        return pushTouchedCapped(cur, { cd });
    }
    const argName = typeof payload.name === 'string' ? TOUCH_TOOL_ARGS[payload.name] : undefined;
    if (argName === undefined)
        return cur;
    const raw = argOf(argName);
    if (typeof raw !== 'string' || raw.trim() === '')
        return cur;
    // F6: dedup only within the CURRENT cursor segment — the items after the
    // last {cd} marker. Since 0.13.5 each relative touch replays against its
    // touch-time cursor, so the same string in different segments is a
    // DIFFERENT directory and must be recorded again; within one segment a
    // repeat is the same directory and stays idempotent (same-reference return
    // preserved for the Object.is contract).
    let segmentStart = 0;
    for (let i = cur.length - 1; i >= 0; i--)
        if (typeof cur[i] === 'object') {
            segmentStart = i + 1;
            break;
        }
    if (cur.slice(segmentStart).includes(raw))
        return cur;
    return pushTouchedCapped(cur, raw);
}
/** Append one item under the TOUCHED_DIRS_CAP. Eviction must NEVER take a {cd}
 * marker — dropping one corrupts the replay cursor for every later relative
 * touch — so the oldest touch (string) goes first; an all-marker state
 * degrades to oldest-first. */
function pushTouchedCapped(items, item) {
    const next = [...items, item];
    if (next.length <= TOUCHED_DIRS_CAP)
        return next;
    const victim = next.findIndex(x => typeof x === 'string');
    next.splice(victim === -1 ? 0 : victim, 1);
    return next;
}
/**
 * Await registration before publishing prompt consumers. DSH 0.2.1-rc.2+
 * returns a callable thenable, so typeof/instanceof checks cannot distinguish
 * it from the old synchronous disposer. Keep the resolved owner's reader;
 * never query another registration after our own registration rejects.
 * Cordis owns disposal on the registering plugin's fiber in both generations.
 */
async function registerTouchedDirsProjection(ctx) {
    try {
        const projections = ctx.get?.('sessionProjections');
        if (projections === undefined || typeof projections.register !== 'function')
            return undefined;
        const handle = await projections.register({
            key: TOUCHED_DIRS_KEY,
            stateVersion: 4, // Refold old caches to retain host-owned workspace-root transitions.
            stateSchema: touchedDirsSchema,
            schema: touchedDirsSchema, // Legacy snapshot-only registry.
            view: (state) => state,
            init: () => [],
            apply: foldTouchedDirs,
        });
        if (typeof handle?.stateOf === 'function') {
            return session => {
                try {
                    const value = handle.stateOf(session);
                    return Array.isArray(value) ? value : undefined;
                }
                catch {
                    return undefined; // A failed read keeps cwd-only activation.
                }
            };
        }
        // Successful old synchronous registration: use its registry read face.
        return session => readTouchedDirs(projections, session);
    }
    catch {
        // Both synchronous throws and asynchronous rejections degrade safely.
        return undefined;
    }
}
/**
 * Read a successfully registered old host's touched-dirs state. Intermediate
 * hosts expose `stateOf(session, key)`; the original published rc line has
 * only `snapshot(session)` (which covers every registered unit). Returns
 * undefined whenever neither path works — touch activation silently
 * degrades to the cwd chain.
 */
function readTouchedDirs(projections, session) {
    const p = projections;
    try {
        if (typeof p?.stateOf === 'function') {
            const v = p.stateOf(session, TOUCHED_DIRS_KEY);
            if (Array.isArray(v))
                return v;
        }
        if (typeof p?.snapshot === 'function') {
            const v = p.snapshot(session)?.values?.[TOUCHED_DIRS_KEY];
            if (Array.isArray(v))
                return v;
        }
    }
    catch {
        // registry present but failing: degrade to cwd-only activation
    }
    return undefined;
}
/**
 * The session's EFFECTIVE cwd — the host workingDirectory service first
 * (it follows `working_directory cd`; absent on lean hosts), else undefined
 * so the caller's frozen-header fallback chain applies. Sync-only: safe
 * inside the systemPrompt text callback (`get` is sync; `ensure` is async
 * and belongs in tool execute paths only).
 */
function workingDirectoryCwd(ctx, agent) {
    const session = agent?.session;
    if (session === undefined)
        return undefined;
    const wd = ctx.get?.('workingDirectory');
    if (wd === undefined || typeof wd.get !== 'function')
        return undefined;
    try {
        const v = wd.get(session);
        return typeof v === 'string' && v !== '' ? v : undefined;
    }
    catch {
        return undefined; // service present but failing: keep the frozen-header fallback
    }
}
/** Every sub-directory tag covering absDir up to (excluding) the project root; nothing when absDir IS the root or sits outside it. */
function dirTagChain(projRoot, absDir, into) {
    const rel = path.relative(projRoot, absDir);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel))
        return;
    const parts = rel.split(path.sep);
    for (let i = 1; i <= parts.length; i++)
        into.add(parts.slice(0, i).join('/'));
}
/**
 * Use the host's published, version-checked projection view to identify
 * workingDirectory's workspace-root generation (v3 on DSH 0.2.3 alpha).
 * This checks one wire key without scanning a Session or cloning its state.
 */
function workspaceMoveMode(ctx, session) {
    const view = session;
    // In 0.3, working-directory state metadata lives on SessionData.
    // If the new API cannot identify a valid live state, do not replay relative paths against a guessed cwd.
    try {
        const data = view.readonlyView?.();
        if (typeof data?.getState === 'function') {
            const meta = data.getState('workingDirectory')?.meta;
            if (meta?.registered !== true || meta.error !== false)
                return 'unknown';
            return meta.stateVersion === 3 ? 'workspace-root' : meta.stateVersion === 1 ? 'legacy' : 'unknown';
        }
    }
    catch {
        return 'unknown';
    }
    const host = ctx;
    const projections = host.get?.('sessionProjections');
    if (typeof projections?.viewCheckpoint !== 'function' || host.get?.('workingDirectory') === undefined)
        return 'legacy';
    try {
        const accepts = (ver) => Object.hasOwn(projections.viewCheckpoint({ workingDirectory: { ver, seq: -1, val: null } }, ['workingDirectory']), 'workingDirectory');
        if (accepts(3))
            return 'workspace-root';
        if (accepts(1))
            return 'legacy';
    }
    catch {
        // A host with an unrecognized directory replay policy must not attribute a
        // relative touch to a guessed directory. Explicit absolute touches stay valid.
    }
    return 'unknown';
}
function registerMemoryGuidance(ctx, touchedDirs) {
    const systemPrompt = ctx.systemPrompt;
    if (systemPrompt === undefined)
        return; // host composition has no systemPrompt service
    // order is REQUIRED and must be a finite number (dsh-system-prompt throws
    // on non-finite orders). 'TOOL_GOAL' is an existing official section key —
    // the memory block sits next to the other cross-turn tool guidance.
    // 'TOOLS' does not exist and yields NaN (found via real DSH host debugging).
    let order;
    try {
        const raw = systemPrompt.getSectionOrder('TOOL_GOAL');
        order = typeof raw === 'number' && Number.isFinite(raw) ? raw : 500;
    }
    catch {
        order = 500;
    }
    systemPrompt.section({
        name: 'dsh-memory:auto',
        order,
        text: (context) => {
            const args = context;
            // v0.11: each assembly carries the calling session's scope key; when it
            // exposes a working directory, both the injected project scope and the
            // path-tag filter follow THAT session (multi-workspace web hosts run
            // many sessions with different cwds). Without it we keep the legacy
            // process-wide behavior — still correct for single-workspace hosts.
            const sessionCwd = workingDirectoryCwd(ctx, args?.agent) ?? sessionCwdOfAgent(args?.agent) ?? sessionCwdOfAgent(args?.scope) ?? extractSessionCwd(args?.scope) ?? process.cwd();
            const projectBase = projectBaseFor(sessionCwd);
            // BUG B fix (v0.11.4): scope admission used the module-level
            // activeScopes(), so a host started from a guarded directory ($HOME,
            // /tmp) had NO project domain even though the session's workspace bucket
            // existed — saved memories never injected back. Admission now follows
            // the session-resolved base.
            const injectScopes = projectBase === undefined ? ['user'] : ['user', 'project'];
            const sections = [];
            for (const scope of injectScopes) {
                const base = scope === 'project' ? projectBase : scopeDir(scope);
                if (base === undefined)
                    continue;
                let index = '';
                try {
                    index = readFileSync(indexFileOf(base), 'utf8');
                }
                catch {
                    continue; // nothing remembered in this scope yet
                }
                let lines = parseIndexLines(index, base); // orphans (deleted memory files) stay out of the prompt
                let hiddenElsewhere = 0;
                if (scope === 'project' && base !== undefined) {
                    // CLAUDE.md semantics (v0.13): root-level (untagged) project memories
                    // always inject; a path tag injects when it names the effective cwd
                    // itself or any of its ancestors (up to the project root), OR a
                    // directory this session TOUCHED — via read/edit/write/grep/glob/
                    // bash/pwsh tool calls — or one of that directory's ancestors. The
                    // set is monotone: touched stays injected until the session ends.
                    // The old over-inclusive rule (any tag DEEPER than the cwd injecting
                    // too) is gone — deep tags now activate exactly when touched.
                    const projRoot = path.resolve(base, '..', '..');
                    const activeTags = new Set();
                    dirTagChain(projRoot, sessionCwd, activeTags);
                    const agentSession = args?.agent?.session;
                    if (agentSession !== undefined) {
                        const touched = touchedDirs?.(agentSession);
                        if (touched !== undefined) {
                            // P1/P2 fix: each relative touch resolves against the cursor AT ITS
                            // TIME — start from the frozen creation cwd and advance through the
                            // recorded working_directory cd markers — never against the
                            // assembly-time cwd (that drops tags after a cd back, P1, and leaks
                            // tags into never-touched areas after a cd forward, P2).
                            const moveMode = workspaceMoveMode(ctx, agentSession);
                            let cursor = sessionCwdOfAgent(args?.agent) ?? sessionCwd;
                            for (const item of touched) {
                                if (item !== null && typeof item === 'object') {
                                    const { cd, workspaceRoot } = item;
                                    if (moveMode === 'unknown' || (workspaceRoot === true) !== (moveMode === 'workspace-root'))
                                        continue;
                                    if (typeof cd === 'string' && cd.trim() !== '')
                                        cursor = path.isAbsolute(cd) ? cd : path.resolve(cursor, cd);
                                    continue;
                                }
                                if (typeof item !== 'string' || item.trim() === '')
                                    continue;
                                if (moveMode === 'unknown' && !path.isAbsolute(item))
                                    continue;
                                const abs = path.isAbsolute(item) ? item : path.resolve(cursor, item);
                                // fold stores raw argument paths: read/edit/write/grep(file) hand us a FILE,
                                // glob/grep(dir)/pwsh hand us a DIRECTORY. dirname alone strips the deepest
                                // tag level for directory-shaped args; raw alone adds one unreachable tag
                                // for file-shaped args (cwd is always a directory, so no saved memory can
                                // ever carry a file-shaped tag). Feeding both covers every arg shape.
                                dirTagChain(projRoot, abs, activeTags);
                                dirTagChain(projRoot, path.dirname(abs), activeTags);
                            }
                        }
                    }
                    const matched = [];
                    for (const l of lines) {
                        // path tag is anchored right after the (YYYY-MM-DD) date stamp —
                        // brackets inside a title or excerpt can never be misread as a tag
                        const m = /\(\d{4}-\d{2}-\d{2}\) \[([^\]]+)\]/.exec(l);
                        if (m === null) {
                            matched.push(l);
                            continue;
                        } // no path tag = root-level
                        if (activeTags.has(m[1]))
                            matched.push(l);
                        else
                            hiddenElsewhere++;
                    }
                    lines = matched;
                }
                const shown = lines.slice(0, 25);
                const droppedByCap = lines.length - shown.length; // B3: cap-dropped entries count too — nothing is silently hidden
                if (shown.length === 0 && hiddenElsewhere === 0 && droppedByCap === 0)
                    continue;
                const label = scope === 'user' ? 'User memories (cross-project, personal)' : 'Project memories (team-shared, filtered to your working area)';
                let sectionText = `### ${label}, newest first:\n` + shown.join('\n');
                if (hiddenElsewhere > 0 || droppedByCap > 0) {
                    // Two-stage lazy loading (v0.7): nothing is silently hidden — the
                    // index says how many memories exist outside the current working
                    // area; memory_search surfaces them on demand, so context cost is
                    // paid only when actually needed.
                    const parts = [];
                    if (droppedByCap > 0)
                        parts.push(`+${droppedByCap} older beyond the 25-line injection cap`);
                    if (hiddenElsewhere > 0)
                        parts.push(shown.length > 0
                            ? `+${hiddenElsewhere} more tagged to areas you haven't touched`
                            : `all ${hiddenElsewhere} memories in this project are tagged to areas you haven't touched`);
                    const hint = `${parts.join('; ')} — memory_search surfaces them.`;
                    sectionText += (shown.length > 0 ? '\n' : '') + `(${hint})`;
                }
                sections.push(sectionText);
            }
            if (sections.length === 0)
                return '';
            return '## Persistent memory (cross-session)\n'
                + sections.join('\n\n')
                + '\n\nUse memory_search / memory_read when prior context, user preferences, or earlier decisions may matter — before re-asking the user. '
                + 'Memory is not proof of current behavior — for consequential claims, inspect the actual owning source. '
                + 'Save at conclusions: durable preferences as user memories and project decisions as project memories; historical records and procedures use kind=reference (on-demand). '
                + 'The dated lines above show what already exists — the same feature/bug/investigation is one topic: update it in place instead of near-duplicating. '
                + 'Unsure whether durable → skip or ask the user; noise costs more than gaps. Never secrets or transient details.';
        },
    });
}
export async function apply(ctx) {
    await refineWithWorkspaceRegistry(ctx);
    const touchedDirs = await registerTouchedDirsProjection(ctx);
    registerMemoryGuidance(ctx, touchedDirs);
    ctx.tools.register(defineTool({
        name: 'memory_save',
        description: SAVE_DESCRIPTION,
        parameters: {
            title: { type: 'string', required: true, description: 'Short title (max ~60 chars) shown in the index.' },
            content: { type: 'string', required: true, description: 'The memory itself. Self-contained plain text or markdown; will matter months later without this chat.' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Optional topical tags for retrieval.' },
            scope: { type: 'string', enum: ['user', 'project'], description: 'Choose explicitly by content: user = preferences valid across projects; project = decisions/conventions specific to the current workspace. Never put project decisions in user. Omitted for compatibility: project when a workspace exists, user otherwise.' },
            kind: { type: 'string', enum: ['memory', 'reference'], description: 'Choose memory for durable preferences/decisions; reference for historical records, session IDs, logs and detailed procedures. References are searchable but never auto-injected. Omitted: preserve existing kind, otherwise memory.' },
            path: { type: 'string', description: 'Optional sub-directory this memory belongs to (relative to project root, e.g. "frontend/src"). Auto-recorded from the session\'s effective working directory if omitted. Untagged (root-level) memories always inject; path-tagged memories inject once the session works in or touches (read/edit/write/grep/glob/shell calls) that area.' },
        },
        output: {
            // Loose object schema: execute returns either the success value or a
            // {code,message} domain-error value (both are valid canonical values).
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }],
        },
        async execute(args, exec) {
            if (exec.signal.aborted)
                return simpleError('aborted', 'Save aborted before completion.');
            if (!validKind(args.kind))
                return simpleError('invalid_input', 'kind must be memory or reference.');
            const title = safeSlice(args.title.trim(), 60);
            const content = safeSlice(args.content.trim(), MAX_CONTENT_CHARS);
            if (!title || !content)
                return simpleError('invalid_input', 'title and content must be non-empty.');
            // v0.11 write-side session scoping: the agent loop sets exec.agent; its
            // session cwd decides BOTH the default project scope and the path tag —
            // reads and writes now target the same per-session workspace bucket (the
            // rc1 read-only asymmetry is gone). v0.13: the cwd is the session's
            // EFFECTIVE directory (host workingDirectory service, which follows
            // `working_directory cd`) with the frozen session header as fallback.
            const agent = exec.agent;
            const sessionCwd = workingDirectoryCwd(ctx, agent) ?? sessionCwdOfAgent(agent);
            const sessionBase = sessionCwd === undefined ? undefined : projectBaseFor(sessionCwd);
            let scope = args.scope;
            const projectBase = sessionCwd === undefined ? scopeDir('project') : sessionBase;
            if (scope === undefined)
                scope = projectBase === undefined ? 'user' : 'project';
            const base = scope === 'project' ? projectBase : scopeDir('user');
            if (base === undefined)
                return simpleError('no_project_scope', 'No project workspace is available for this session. Select the project working directory before saving project decisions; do not save them as user preferences.');
            const r = await saveMemoryCore({ scope, kind: args.kind, base, title, content, tags: args.tags, memPathArg: args.path, sessionCwd });
            return r.ok ? r : simpleError(r.code ?? 'save_failed', r.error);
        },
        presentCall: args => ({ card: 'generic', title: `Save memory: ${args.title}` }),
    }));
    ctx.tools.register(defineTool({
        name: 'memory_update',
        description: 'Update or reclassify one saved item by id, preserving an original backup. Project access is limited to this session. For consolidation load the memory-organize skill; preserve evidence as reference.',
        parameters: {
            id: { type: 'string', required: true, description: 'Existing memory id.' },
            scope: { type: 'string', required: true, enum: ['user', 'project'], description: 'Current owner scope.' },
            targetScope: { type: 'string', enum: ['user', 'project'], description: 'Optional new owner; project means current workspace.' },
            kind: { type: 'string', enum: ['memory', 'reference'], description: 'memory = standing index; reference = on-demand only. Omitted preserves current kind.' },
            title: { type: 'string', description: 'Optional replacement title.' },
            content: { type: 'string', description: 'Optional replacement content; preserve source ids when consolidating.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }],
        },
        async execute(args, exec) {
            if (exec.signal.aborted)
                return simpleError('aborted', 'Update aborted.');
            const projectBase = projectBasesFor(ctx, exec)[0];
            let result = { ok: false, error: 'Update did not complete.' };
            await updateMemoryCore({ ...args, targetWorkspace: projectBase === undefined ? undefined : path.resolve(projectBase, '..', '..') }, (_status, value) => { result = value; }, async (body, reply) => {
                if (body.scope === 'user')
                    return USER_DIR;
                if (body.scope === 'project' && projectBase !== undefined)
                    return projectBase;
                reply(400, { ok: false, error: body.scope === 'project' ? 'No current project workspace; do not move project decisions into user memory.' : 'scope must be user or project' });
                return undefined;
            });
            return result;
        },
        presentCall: args => ({ card: 'generic', title: `Update memory: ${args.id}` }),
    }));
    ctx.tools.register(defineTool({
        name: 'memory_search',
        description: SEARCH_DESCRIPTION,
        parameters: {
            query: { type: 'string', required: true, description: 'Keyword or phrase to look for.' },
            limit: { type: 'number', description: `Max results (default ${DEFAULT_SEARCH_LIMIT}, max 20).` },
            kind: { type: 'string', enum: ['memory', 'reference'], description: 'Optional purpose filter; omitted searches memories and references.' },
            scope: { type: 'string', enum: ['user', 'project'], description: 'Restrict search to one scope; default searches both.' },
        },
        output: {
            // Loose object schema: execute returns either the success value or a
            // {code,message} domain-error value (both are valid canonical values).
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }],
        },
        async execute(args, exec) {
            if (exec.signal.aborted)
                return simpleError('aborted', 'Search aborted.');
            const q = args.query.trim();
            if (!q)
                return simpleError('invalid_input', 'query must be non-empty.');
            const limit = Math.min(Math.max(Math.trunc(args.limit ?? DEFAULT_SEARCH_LIMIT), 1), 20);
            const lower = q.toLowerCase();
            const scopes = args.scope === undefined ? (projectBasesFor(ctx, exec).length > 0 ? ['user', 'project'] : ['user']) : [args.scope]; // BUG B fix: admission follows session-resolved buckets
            const matches = [];
            for (const scope of scopes) {
                // v0.11.1: the project scope follows the calling session's workspace
                // only. The service anchor is used only when session cwd is absent.
                const bases = scope === 'project' ? projectBasesFor(ctx, exec) : [scopeDir(scope)].filter((b) => b !== undefined);
                for (const base of bases) {
                    // Omit absent fields: DSH rejects workspace: undefined before PTC rendering.
                    const workspace = scope === 'project' ? { workspace: path.resolve(base, '..', '..') } : {};
                    const dir = memoryDirOf(base);
                    const files = (await fs.readdir(dir).catch(() => [])).filter(f => f.endsWith('.md')).sort().reverse();
                    for (const f of files) {
                        if (matches.length >= limit)
                            break;
                        const text = await fs.readFile(path.join(dir, f), 'utf8').catch(() => '');
                        const kind = memoryKind(text);
                        if (args.kind !== undefined && args.kind !== kind)
                            continue;
                        if (f.toLowerCase().includes(lower)) {
                            matches.push({ scope, kind, id: f.replace(/\.md$/, ''), title: f.replace(/\.md$/, ''), excerpt: '(id match)', ...workspace }); // B2: same entry shape as the content branch
                            continue;
                        }
                        if (text.toLowerCase().includes(lower)) {
                            const titleLine = /^#\s+(.+)$/m.exec(text)?.[1] ?? f;
                            matches.push({ scope, kind, id: f.replace(/\.md$/, ''), title: titleLine, excerpt: excerpt(text, q), ...workspace }); // B2: model can tell which workspace a project hit came from
                        }
                    }
                }
            }
            return { query: q, total: matches.length, matches };
        },
        presentCall: args => ({ card: 'generic', title: `Search memory: ${args.query}` }),
    }));
    ctx.tools.register(defineTool({
        name: 'memory_read',
        description: 'Read one full memory by id (as returned by memory_search or memory_list). Uses when an excerpt looks relevant and the complete context matters. Project scope is checked first, then user scope.',
        parameters: {
            id: { type: 'string', required: true, description: 'Memory id, e.g. 20261004-181500-prefer-pnpm.' },
        },
        output: {
            // Loose object schema: execute returns either the success value or a
            // {code,message} domain-error value (both are valid canonical values).
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }],
        },
        async execute(args, exec) {
            if (exec.signal.aborted)
                return simpleError('aborted', 'Read aborted.');
            const safe = args.id.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, ''); // C7: allow underscore, matching the panel's charset
            // Field set mirrors Claude Code's shipped project_memory_read contract
            // (sdk-tools.d.ts): content?, local_file?, size_bytes, updated_at,
            // truncated — oversized memories return a truncated preview plus the
            // on-disk path instead of flooding the context window.
            for (const scope of ['project', 'user']) {
                // v0.11.1: project reads try the calling session's workspace first,
                // with anchor fallback only when session cwd is unavailable.
                const bases = scope === 'project' ? projectBasesFor(ctx, exec) : [scopeDir(scope)].filter((b) => b !== undefined);
                for (const base of bases) {
                    const file = path.join(memoryDirOf(base), `${safe}.md`);
                    try {
                        const [content, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
                        const size_bytes = stat.size;
                        const updated_at = stat.mtime.toISOString();
                        if (content.length > 4000) {
                            let cut = content.slice(0, 4000);
                            const last = cut.charCodeAt(cut.length - 1);
                            if (last >= 0xD800 && last <= 0xDBFF)
                                cut = cut.slice(0, -1); // don't split a surrogate pair
                            return { id: safe, scope, kind: memoryKind(content), content: cut, truncated: true, local_file: file, size_bytes, updated_at };
                        }
                        // identical field set in both branches: Record<string, JsonValue> rejects undefined-valued keys
                        return { id: safe, scope, kind: memoryKind(content), content, truncated: false, local_file: file, size_bytes, updated_at };
                    }
                    catch {
                        continue;
                    }
                }
            }
            return simpleError('memory_not_found', `No memory with id ${safe}. Use memory_search to find valid ids.`);
        },
        presentCall: args => ({ card: 'generic', title: `Read memory: ${args.id}` }),
    }));
    ctx.tools.register(defineTool({
        name: 'memory_list',
        description: 'List current user/project memories and separately labeled references. Reference details stay on demand; use memory_search for topical lookup.',
        parameters: {
            limit: { type: 'number', description: `Max entries per scope (default ${DEFAULT_SEARCH_LIMIT}, max 50).` },
        },
        output: {
            // Loose object schema: execute returns either the success value or a
            // {code,message} domain-error value (both are valid canonical values).
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }],
        },
        async execute(args, exec) {
            if (exec.signal.aborted)
                return simpleError('aborted', 'List aborted.');
            const limit = Math.min(Math.max(Math.trunc(args.limit ?? DEFAULT_SEARCH_LIMIT), 1), 50);
            const out = {};
            const listScopes = projectBasesFor(ctx, exec).length > 0 ? ['user', 'project'] : ['user']; // BUG B fix
            for (const scope of listScopes) {
                // List the active project only; an unrelated service anchor is excluded.
                const bases = scope === 'project' ? projectBasesFor(ctx, exec) : [scopeDir(scope)].filter((b) => b !== undefined);
                let all = [];
                const seenIds = new Set();
                for (const base of bases) {
                    for (const line of await readIndex(base)) {
                        const idMatch = /\(memories\/([^)]+)\)/.exec(line)?.[1];
                        if (idMatch !== undefined && seenIds.has(idMatch))
                            continue;
                        if (idMatch !== undefined)
                            seenIds.add(idMatch);
                        all.push(line);
                    }
                }
                const lines = all.slice(0, limit);
                const references = bases.flatMap(base => scopeStats(base).entries.filter(e => e.kind === 'reference').map(e => ({ id: String(e.id), title: String(e.title), kind: 'reference' })));
                out[scope] = { total: all.length + references.length, truncated: all.length > lines.length || references.length > limit, entries: lines, references: references.slice(0, limit) };
            }
            return out;
        },
        presentCall: () => ({ card: 'generic', title: 'List memories (both scopes)' }),
    }));
    // P1 visual editor data bridge: a read-only JSON API served by the host
    // webServer. Runtime-injected (NOT a top-level inject) so hosts without a
    // web server keep every tool working — the panel just has no data source.
    void recordWorkspace();
    if (typeof ctx.inject !== 'function')
        return; // minimal hosts/test stubs without runtime inject: tools keep working, panel has no data source
    ctx.inject(['webServer'], (webCtx) => {
        const webServer = webCtx.webServer;
        if (webServer === undefined)
            return;
        webServer.register({
            kind: 'exact', // A2: host routes are {kind,path,handler}; method policing lives in the origin gate
            path: '/dsh-memory/api/v1/list',
            handler: async (request, response) => {
                if (!isTrustedPanelRequest(request, 'GET')) {
                    refuseCrossOrigin(response);
                    return;
                }
                try {
                    const payload = await buildPanelPayload(ctx);
                    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
                    response.end(JSON.stringify(payload));
                }
                catch {
                    response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
                    response.end(JSON.stringify({ error: 'panel payload failed' }));
                }
            },
        });
        webServer.register({
            kind: 'exact', // A2
            path: '/dsh-memory/api/v1/save',
            handler: async (request, response) => {
                if (!isTrustedPanelRequest(request, 'POST')) {
                    refuseCrossOrigin(response);
                    return;
                }
                await handlePanelSave(ctx, request, response);
            },
        });
        webServer.register({
            kind: 'exact', // A2
            path: '/dsh-memory/api/v1/delete',
            handler: async (request, response) => {
                if (!isTrustedPanelRequest(request, 'POST')) {
                    refuseCrossOrigin(response);
                    return;
                }
                await handlePanelDelete(ctx, request, response);
            },
        });
        webServer.register({
            kind: 'exact', // A2
            path: '/dsh-memory/api/v1/update',
            handler: async (request, response) => {
                if (!isTrustedPanelRequest(request, 'POST')) {
                    refuseCrossOrigin(response);
                    return;
                }
                await handlePanelUpdate(ctx, request, response);
            },
        });
        webServer.register({
            kind: 'exact', // A2
            path: '/dsh-memory/api/v1/read',
            handler: async (request, response) => {
                if (!isTrustedPanelRequest(request, 'POST')) {
                    refuseCrossOrigin(response);
                    return;
                }
                await handlePanelRead(ctx, request, response);
            },
        });
    });
}
