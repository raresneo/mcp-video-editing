// Test cap-coadă pe un server pornit: handshake, lista de tool-uri, un job real.
// Scrie în video_jobs și în bucket, deci nu-l rula pe producție fără motiv.
//   MCP_URL=http://localhost:10000 CRON_SECRET=... node test-client.mjs
const url = process.env.MCP_URL;
const secret = process.env.MCP_TOKEN || process.env.CRON_SECRET;
if (!url || !secret) {
  console.error("Setează MCP_URL și CRON_SECRET (sau MCP_TOKEN)");
  process.exit(1);
}

let nextId = 1;

async function rpc(method, params) {
  const res = await fetch(url + '/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + secret },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params })
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}, răspuns care nu e JSON: ${text.slice(0, 200)}`);
  }
  if (json.error) {
    // Eroare JSON-RPC ({ code, message }) sau refuz HTTP ({ error: 'unauthorized' }).
    const detail = typeof json.error === 'object' ? json.error.message : json.error;
    throw new Error(`${method}: HTTP ${res.status}, ${detail}`);
  }
  return json.result;
}

// Obiectul JSON din rezultatul unui tool. Aruncă dacă tool-ul a răspuns cu isError.
async function callTool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  const text = result.content?.[0]?.text ?? '';
  if (result.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

const TEST_CLIP = 'https://raw.githubusercontent.com/mdn/learning-area/master/html/multimedia-and-embedding/video-and-audio-content/rabbit320.mp4';

async function main() {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1' }
  });
  console.log(`\n[Server] ${init.serverInfo.name} ${init.serverInfo.version}, protocol ${init.protocolVersion}`);

  const { tools } = await rpc('tools/list', {});
  console.log(`[Tools] ${tools.length}: ${tools.map((t) => t.name).join(', ')}`);

  console.log('\n[Acceptance Test] add_captions (drawtext test)');
  const job = await callTool('add_captions', {
    video_url: TEST_CLIP,
    captions: [
      { text: 'Salut!', start_s: 0, end_s: 2, style: { color: 'white', highlight_color: 'blue', font_size: 54 } },
      { text: 'Ce faci?', start_s: 2, end_s: 4, style: { color: 'yellow', highlight_color: 'red', font_size: 54 } }
    ],
    idempotency_key: `test-captions-${Date.now()}`
  });
  if (!job.job_id) throw new Error('Nu s-a returnat job_id');

  process.stdout.write('⏳ Aștept procesarea');
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 5000));
    process.stdout.write('.');

    const state = await callTool('get_job_status', { job_id: job.job_id });
    if (state.status === 'completed') {
      console.log(`\n✅ SUCCES -> ${state.output_url}`);
      return;
    }
    if (state.status === 'failed') {
      console.log(`\n❌ FAIL: job failed: ${state.error}`);
      return;
    }
  }
  console.log('\n❌ FAIL: Timeout la poll');
}

main().catch((e) => {
  console.error(`\n❌ FAIL: ${e.message}`);
  process.exit(1);
});
