#!/usr/bin/env node
// Make a video with a MuAPI model from the command line, without the web app.
//
//   node scripts/muapi-video.mjs balance
//   node scripts/muapi-video.mjs generate --model seedance-2.5-omni-reference \
//        --prompt-file prompt.txt --image a.png --image b.png --audio voice.mp3 \
//        --duration 30 --aspect 9:16 --resolution 720p --out out.mp4 [--yes]
//
// The key is read from MUAPI_API_KEY (environment or .env.local in the repo root) and is never printed.
// Without --yes, "generate" is a dry run: it uploads nothing, spends nothing and prints the request it would send.
// The request id is saved next to --out, so an interrupted run can be resumed with:
//   node scripts/muapi-video.mjs resume --id <request id> --out out.mp4

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.muapi.ai/api/v1";

function loadKey() {
  if (process.env.MUAPI_API_KEY) return process.env.MUAPI_API_KEY.trim();
  const envFile = path.join(ROOT, ".env.local");
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*MUAPI_API_KEY\s*=\s*["']?([^"'\s#]+)/);
      if (m) return m[1];
    }
  }
  fail("No MUAPI_API_KEY found. Paste your key after MUAPI_API_KEY= in .env.local (repo root).");
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith("--") ? true : (i++, next);
    if (out[key] === undefined) out[key] = value;
    else out[key] = [].concat(out[key], value);
  }
  return out;
}

const list = (v) => (v === undefined ? [] : [].concat(v));

async function call(key, method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { "x-api-key": key, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) fail(`${method} ${url.replace(API, "")} failed: ${res.status} ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; }
}

async function upload(key, file) {
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(file)]), path.basename(file));
  const res = await fetch(`${API}/upload_file`, { method: "POST", headers: { "x-api-key": key }, body: form });
  const text = await res.text();
  if (!res.ok) fail(`Upload of ${file} failed: ${res.status} ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  const url = data.url || data.file_url || data.data?.url;
  if (!url) fail(`Upload of ${file} returned no URL`);
  console.log(`uploaded ${path.basename(file)}`);
  return url;
}

async function waitFor(key, id, out) {
  const started = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    let result;
    try {
      result = await call(key, "GET", `${API}/predictions/${id}/result`);
    } catch {
      continue;
    }
    const status = String(result.status || "").toLowerCase();
    process.stdout.write(`\r${status || "waiting"}  ${Math.round((Date.now() - started) / 1000)} s   `);
    if (["completed", "succeeded", "success"].includes(status)) {
      const url = result.outputs?.[0] || result.url || result.output?.url;
      if (!url) fail(`\nFinished but no video URL in the result: ${JSON.stringify(result).slice(0, 300)}`);
      const res = await fetch(url);
      if (!res.ok) fail(`\nDownload failed: ${res.status}`);
      fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
      console.log(`\nsaved ${out}`);
      if (result.cost) console.log(`cost: ${JSON.stringify(result.cost)}`);
      return;
    }
    if (["failed", "error", "cancelled", "canceled"].includes(status)) {
      fail(`\nGeneration failed: ${JSON.stringify(result.error || result.message || result).slice(0, 400)}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 13).join("\n"));
    return;
  }
  if (cmd === "balance") {
    const key = loadKey();
    console.log(JSON.stringify(await call(key, "GET", `${API}/account/balance`)));
    return;
  }

  if (cmd === "resume") {
    const key = loadKey();
    if (!args.id || !args.out) fail("resume needs --id and --out");
    await waitFor(key, args.id, path.resolve(args.out));
    return;
  }

  if (cmd !== "generate") fail(`Unknown command ${cmd}`);
  const model = args.model;
  if (!model) fail("--model is required (e.g. seedance-2.5-omni-reference)");
  const prompt = args["prompt-file"] ? fs.readFileSync(args["prompt-file"], "utf8").trim() : args.prompt;
  if (!prompt) fail("--prompt or --prompt-file is required");
  const out = path.resolve(args.out || "muapi-output.mp4");
  const images = list(args.image), audios = list(args.audio), videos = list(args.video);
  for (const f of [...images, ...audios, ...videos]) if (!fs.existsSync(f)) fail(`Missing file ${f}`);

  const payload = {
    prompt,
    duration: Number(args.duration || 5),
    aspect_ratio: args.aspect || "9:16",
    ...(args.resolution ? { resolution: args.resolution } : {}),
    ...(args.seed ? { seed: Number(args.seed) } : {}),
    ...(args["task-type"] ? { omni_reference_task_type: args["task-type"] } : {}),
  };

  if (!args.yes) {
    console.log("Dry run, nothing uploaded or spent. Add --yes to generate.");
    console.log(JSON.stringify({ model, ...payload, images, audios, videos }, null, 2));
    return;
  }

  const key = loadKey();
  if (images.length) payload.images_list = await Promise.all(images.map((f) => upload(key, f)));
  if (audios.length) payload.audios_list = await Promise.all(audios.map((f) => upload(key, f)));
  if (videos.length) payload.videos_list = await Promise.all(videos.map((f) => upload(key, f)));

  const submitted = await call(key, "POST", `${API}/${model}`, payload);
  const id = submitted.request_id || submitted.id;
  if (!id) fail(`No request id returned: ${JSON.stringify(submitted).slice(0, 300)}`);
  fs.writeFileSync(`${out}.request.json`, JSON.stringify({ id, model, payload }, null, 2));
  console.log(`submitted ${model}, request ${id}`);
  await waitFor(key, id, out);
}

main().catch((e) => fail(e.stack || String(e)));
