import { lookup } from "node:dns/promises";
import { Agent, request } from "node:https";
import { BlockList, isIP } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { normalize, sha, SERVICE_NAME, type ProbeResult, type Tool, type TrialInput } from "./model.ts";

const blocked = new BlockList();
for (const [network,bits] of [
  ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],
  ["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],
  ["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3],["168.63.129.16",32],
] as const) blocked.addSubnet(network,bits,"ipv4");
for (const [network,bits] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]] as const)
  blocked.addSubnet(network,bits,"ipv6");
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::",3,"ipv6");

export function publicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address,"ipv4");
  if (family === 6) return globalIpv6.check(address,"ipv6") && !blocked.check(address,"ipv6");
  return false;
}

class RemoteFailure extends Error {
  constructor(readonlyCode: string) { super(readonlyCode); }
}
function secureUrl(value: URL) {
  if (value.protocol !== "https:" || value.port || value.username || value.password || value.hash ||
      isIP(value.hostname) || value.hostname.startsWith("[") || !value.hostname.includes("."))
    throw new RemoteFailure("address_refused");
  return value;
}
type Address = { address: string; family: number };
type Reply = { status: number; location?: string; session?: string; type?: string; body: AsyncIterable<Buffer> };
type Exchange = (url: URL, address: Address, input: string, headers: Record<string,string>, agent: Agent, signal: AbortSignal) => Promise<Reply>;

const httpsExchange: Exchange = (url,address,input,headers,agent,signal) => new Promise((resolve,reject) => {
  // The socket uses this exact DNS answer. TLS still authenticates the hostname in the URL.
  const outgoing = request(url, { method:"POST", headers, agent, signal, family:address.family,
    lookup: (_hostname,_options,callback) => callback(null,address.address,address.family) }, response => resolve({
    status: response.statusCode ?? 0, location: response.headers.location, type: response.headers["content-type"],
    session: typeof response.headers["mcp-session-id"] === "string" ? response.headers["mcp-session-id"] : undefined,
    body: response,
  }));
  outgoing.on("error",reject);
  outgoing.end(input);
});

async function untilAbort<T>(promise: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    return await Promise.race([promise,new Promise<never>((_,reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort",abort,{once:true});
    })]);
  } finally { signal.removeEventListener("abort",abort); }
}

const maxBody = 512 * 1024;
const protocols = ["2024-11-05","2025-03-26","2025-06-18","2025-11-25"];
type Dict = Record<string,unknown>;
const record = (value: unknown): Dict | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Dict : null;

async function payload(reply: Reply,id: number | undefined,take: (bytes: number) => void) {
  const isStream = reply.type?.toLowerCase().startsWith("text/event-stream");
  const chunks: Buffer[] = [];
  const decoder = new StringDecoder("utf8");
  let pending = "", data: string[] = [], bytes = 0;
  for await (const chunk of reply.body) {
    bytes += chunk.length;
    if (bytes > maxBody) throw new RemoteFailure("response_limit");
    take(chunk.length);
    if (id === undefined) continue;
    if (!isStream) { chunks.push(chunk); continue; }
    pending += decoder.write(chunk);
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /,"").replace(/\r$/,""));
      else if (!line.trim() && data.length) {
        const candidate = record(JSON.parse(data.join("\n")));
        if (candidate?.id === id && candidate.jsonrpc === "2.0") return candidate;
        data = [];
      }
    }
  }
  if (id === undefined) return null;
  if (isStream) throw new RemoteFailure("invalid_response");
  const value = record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (value?.id !== id || value.jsonrpc !== "2.0") throw new RemoteFailure("invalid_response");
  return value;
}

export function remoteGateway(options: { resolve?: (hostname: string) => Promise<Address[]>; exchange?: Exchange; deadline?: number } = {}) {
  const resolve = options.resolve ?? (hostname => lookup(hostname,{all:true}));
  const exchange = options.exchange ?? httpsExchange;
  return async (endpoint: string, hash: string, call: TrialInput["calls"][number]): Promise<ProbeResult> => {
    const probe: ProbeResult = { calls:[], timingsMs:{} };
    const signal = AbortSignal.timeout(options.deadline ?? 8000);
    let agent = new Agent({ keepAlive:true, maxSockets:1 });
    let stage = "initialize", session: string | undefined, protocol: string | undefined;
    let url: URL, address: Address;
    let total = 0;
    const resolvePublic = async (endpoint: URL) => {
      const results = await untilAbort(resolve(endpoint.hostname),signal);
      if (!results.length || results.some(item => isIP(item.address) !== item.family || !publicAddress(item.address)))
        throw new RemoteFailure("address_refused");
      return results.find(item => item.family === 4) ?? results[0];
    };
    const rpc = async (method: string,id?: number,params?: unknown) => {
      const input = JSON.stringify({jsonrpc:"2.0",id,method,params});
      for (let redirects = 0; ; redirects++) {
        const reply = await exchange(url,address,input,{
          "Content-Type":"application/json", Accept:"application/json, text/event-stream",
          "Content-Length":String(Buffer.byteLength(input)),
          ...(session ? { "Mcp-Session-Id":session } : {}), ...(protocol ? { "MCP-Protocol-Version":protocol } : {}),
        },agent,signal);
        if (reply.status >= 300 && reply.status < 400) {
          if (method === "tools/call" || ![307,308].includes(reply.status) || redirects >= 2 || !reply.location)
            throw new RemoteFailure("redirect_refused");
          const next = secureUrl(new URL(reply.location,url));
          if (next.hostname !== url.hostname) throw new RemoteFailure("redirect_refused");
          agent.destroy();
          agent = new Agent({keepAlive:true,maxSockets:1});
          address = await resolvePublic(next);
          url = next;
          continue;
        }
        if (reply.status < 200 || reply.status >= 300)
          throw new RemoteFailure([401,403].includes(reply.status) ? "authentication_required" : "http_error");
        if (reply.session && /^[!-~]{1,200}$/.test(reply.session)) session = reply.session;
        return payload(reply,id,bytes => {
          total += bytes;
          if (total > 2 * maxBody) throw new RemoteFailure("response_limit");
        });
      }
    };
    try {
      url = secureUrl(new URL(endpoint));
      address = await resolvePublic(url);
      const init = record((await rpc("initialize",1,{protocolVersion:"2025-03-26",capabilities:{},
        clientInfo:{name:SERVICE_NAME,version:"0.1.0"}}))?.result);
      if (!init || typeof init.protocolVersion !== "string" || !protocols.includes(init.protocolVersion))
        throw new RemoteFailure("invalid_response");
      protocol = init.protocolVersion;
      await rpc("notifications/initialized");
      stage = "tools_list";
      const tools: Tool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const listed = record((await rpc("tools/list",page+2,cursor ? {cursor} : {}))?.result);
        if (!Array.isArray(listed?.tools)) throw new RemoteFailure("invalid_response");
        for (const item of listed.tools) {
          const tool = record(item);
          if (!tool || typeof tool.name !== "string") throw new RemoteFailure("invalid_response");
          const {name,description,inputSchema,outputSchema,title,annotations} = tool;
          tools.push({name,description,inputSchema,outputSchema,title,annotations});
        }
        if (listed.nextCursor === undefined || listed.nextCursor === null || listed.nextCursor === "") { cursor=undefined; break; }
        if (typeof listed.nextCursor !== "string") throw new RemoteFailure("invalid_response");
        cursor = listed.nextCursor;
      }
      if (cursor || tools.length > 200 || new Set(tools.map(tool=>tool.name)).size !== tools.length)
        throw new RemoteFailure("surface_limit");
      probe.tools = tools;
      if (sha(normalize(tools)) !== hash) return probe;
      if (!tools.some(tool => tool.name === call.tool)) return probe;
      stage = "call";
      const started = performance.now();
      const item: ProbeResult["calls"][number] = {tool:call.tool,status:"unavailable",ms:0,attempted:true};
      probe.calls.push(item);
      try {
        const reply = await rpc("tools/call",10,{name:call.tool,arguments:call.arguments});
        const value = reply?.error ?? reply?.result;
        if (value === undefined) throw new RemoteFailure("invalid_response");
        item.status = reply?.error ? "rpc_error" : record(value)?.isError ? "tool_error" : "ok";
        const serialized = JSON.stringify(value);
        item.untrustedData = value;
        if (Buffer.byteLength(serialized) > 16384) {
          item.status += "_output_omitted";
          item.summary = {bytes:Buffer.byteLength(serialized),sha256:sha(value),preview:Array.from(serialized).slice(0,500).join("")};
          delete item.untrustedData;
        }
      } finally { item.ms = Math.round(performance.now()-started); }
    } catch(error) {
      probe.failure = {stage,code:signal.aborted ? "deadline" : error instanceof RemoteFailure ? error.message : "remote_unavailable"};
      if (probe.calls[0]) probe.calls[0].status = probe.failure.code;
    } finally { agent.destroy(); }
    return probe;
  };
}
