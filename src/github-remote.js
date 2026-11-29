// GitHub remote: reads and writes one file per script in a private repository through the
// GitHub REST API (https://api.github.com), using a fine-grained personal access token.
//
//   createGitHubRemote({ owner, repo, branch = "main", token, fetch = globalThis.fetch })
//     .check()            -> { ok: true } | throws RemoteError   (repo reachable, token can write)
//     .listFiles()        -> [{ id, sha }]   one tree call, filtered to scripts/*.json; empty repo is []
//     .get(sha)           -> doc             blob (base64 -> UTF-8 -> JSON)
//     .put(doc, prevSha)  -> { sha }         create or update scripts/<encodeURIComponent(id)>.json
//     .del(id, prevSha)   -> void            delete the same path
//
// Every failure is a RemoteError whose .kind is "auth", "conflict", "missing", "rate",
// "network", or "other". The token is sent only in the Authorization header to
// api.github.com; it never appears in a URL, a message, or a log line.

const API = "https://api.github.com";
const FILE_RE = /^scripts\/([^/]+)\.json$/;

export class RemoteError extends Error {
  constructor(kind, message, { status = 0, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = "RemoteError";
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// ---------- Unicode-safe base64 ----------

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function base64ToUtf8(b64) {
  const bin = atob(String(b64 || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

// The exact bytes stored for a script (scriptdoc/1, one-space indent, trailing newline).
export function serializeDoc(doc) {
  return JSON.stringify(doc, null, 1) + "\n";
}

export function scriptPath(id) {
  return `scripts/${encodeURIComponent(id)}.json`;
}

// ---------- the remote ----------

export function createGitHubRemote({ owner, repo, branch = "main", token, fetch: fetchFn = globalThis.fetch } = {}) {
  if (!owner || !repo) throw new Error("A GitHub owner and repository name are required.");
  if (!token) throw new Error("A GitHub token is required.");
  if (typeof fetchFn !== "function") throw new Error("This browser cannot make network requests (fetch is missing).");
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const where = `${owner}/${repo}`;

  async function call(method, path, { body, keepalive = false } = {}) {
    const init = {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      cache: "no-store",
    };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
      if (keepalive && init.body.length < 60000) init.keepalive = true;
    }
    let res;
    try {
      res = await fetchFn(API + path, init);
    } catch (err) {
      throw new RemoteError("network", "GitHub could not be reached (no connection, or the request was interrupted).");
    }
    let data = null;
    const text = await res.text().catch(() => "");
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (err) {
        data = null;
      }
    }
    if (res.ok) return { status: res.status, data };
    throw classify(res, data);
  }

  function header(res, name) {
    try {
      return res.headers && res.headers.get ? res.headers.get(name) : null;
    } catch (err) {
      return null;
    }
  }

  function classify(res, data) {
    const status = res.status;
    const ghMessage = data && typeof data.message === "string" ? data.message : "";
    const detail = ghMessage ? ` GitHub said: "${ghMessage.split("\n")[0]}"` : "";
    const remaining = header(res, "x-ratelimit-remaining");
    const retryAfter = header(res, "retry-after");
    const reset = header(res, "x-ratelimit-reset");
    const rateLimited =
      status === 429 ||
      (status === 403 && (remaining === "0" || retryAfter !== null || /rate limit/i.test(ghMessage)));
    if (rateLimited) {
      let retryAfterMs = 0;
      if (retryAfter !== null && !Number.isNaN(Number(retryAfter))) retryAfterMs = Number(retryAfter) * 1000;
      else if (reset !== null && !Number.isNaN(Number(reset))) retryAfterMs = Math.max(0, Number(reset) * 1000 - Date.now());
      return new RemoteError("rate", `GitHub's rate limit was reached; syncing will retry.${detail}`, { status, retryAfterMs });
    }
    if (status === 401 || status === 403) {
      return new RemoteError("auth", `GitHub refused the token for ${where} (HTTP ${status}). The token needs replacing.${detail}`, { status });
    }
    if (status === 409) return new RemoteError("conflict", `The file changed on GitHub since this device last saw it (HTTP 409).${detail}`, { status });
    if (status === 422 && /sha/i.test(ghMessage)) {
      return new RemoteError("conflict", `The file changed on GitHub since this device last saw it (HTTP 422).${detail}`, { status });
    }
    if (status === 404) return new RemoteError("missing", `Not found on GitHub (HTTP 404): ${where} may not exist, or the token cannot see it.${detail}`, { status });
    return new RemoteError("other", `GitHub returned HTTP ${status}.${detail}`, { status });
  }

  function contentsPath(id) {
    // The file name is encodeURIComponent(id); the URL path segment encodes that name again.
    return `${repoPath}/contents/scripts/${encodeURIComponent(encodeURIComponent(id))}.json`;
  }

  async function check() {
    const { data } = await call("GET", repoPath);
    const perms = data && data.permissions;
    if (perms && perms.push === false) {
      throw new RemoteError("auth", `The token can read ${where} but cannot write to it. Give it "Contents: Read and write" access.`, { status: 403 });
    }
    return { ok: true };
  }

  async function listFiles() {
    let result;
    try {
      result = await call("GET", `${repoPath}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    } catch (err) {
      // An empty repository has no tree yet (409), and a branch that does not exist yet is 404.
      // The list is marked so the sync layer can tell "no tree" from "a tree with no scripts".
      if (err.kind === "conflict" || err.kind === "missing") return Object.defineProperty([], "noTree", { value: true });
      throw err;
    }
    const data = result.data || {};
    if (data.truncated) {
      throw new RemoteError("other", "GitHub returned an incomplete file list (the repository tree is truncated), so syncing stopped rather than guess.");
    }
    if (!Array.isArray(data.tree)) throw new RemoteError("other", "GitHub returned a file list in an unexpected shape.");
    const out = [];
    for (const entry of data.tree) {
      if (!entry || entry.type !== "blob") continue;
      const m = FILE_RE.exec(entry.path || "");
      if (!m) continue;
      let id;
      try {
        id = decodeURIComponent(m[1]);
      } catch (err) {
        continue;
      }
      out.push({ id, sha: entry.sha });
    }
    return out;
  }

  async function get(sha) {
    const { data } = await call("GET", `${repoPath}/git/blobs/${encodeURIComponent(sha)}`);
    if (!data || typeof data.content !== "string") throw new RemoteError("other", `GitHub returned blob ${sha} in an unexpected shape.`);
    let text;
    try {
      text = data.encoding === "base64" || !data.encoding ? base64ToUtf8(data.content) : String(data.content);
      return JSON.parse(text);
    } catch (err) {
      throw new RemoteError("other", `A script file on GitHub (blob ${sha}) is not valid UTF-8 JSON: ${err.message}`);
    }
  }

  async function put(doc, prevSha, { keepalive = false } = {}) {
    if (!doc || !doc.id) throw new RemoteError("other", "Cannot upload a script without an id.");
    const body = {
      message: `${prevSha ? "Update" : "Add"} ${doc.title || "Untitled"} (${doc.id})`,
      content: utf8ToBase64(serializeDoc(doc)),
      branch,
    };
    if (prevSha) body.sha = prevSha;
    const { data } = await call("PUT", contentsPath(doc.id), { body, keepalive });
    const sha = data && data.content && data.content.sha;
    if (!sha) throw new RemoteError("other", "GitHub accepted the upload but did not report the file's new version.");
    return { sha };
  }

  async function del(id, prevSha, { keepalive = false } = {}) {
    await call("DELETE", contentsPath(id), { body: { message: `Delete ${id}`, sha: prevSha, branch }, keepalive });
  }

  return { check, listFiles, get, put, del, owner, repo, branch };
}
