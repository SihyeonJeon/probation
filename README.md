# Probation

Probation tests a candidate MCP server in a disposable sandbox before an agent adopts it. The agent brings a need and proposes probe calls, and a person reviews the resulting evidence and pins the tool surface.

Try it at [probation-mcp.vercel.app](https://probation-mcp.vercel.app/). In the saved Web Fetch trial, Wellknown recorded 12 tools on the remote endpoint and the npm package listed seven. The call requested `example.com` and the sandbox contacted the npm registry and Pipeworx's gateway. [Web Fetch evidence](https://probation-mcp.vercel.app/t/dbcb4019-97aa-44c0-8287-66ac8aea3ca6)

## Connect an agent

Add `https://probation-mcp.vercel.app/mcp` as a Streamable HTTP MCP server. The following Node.js client uses the MCP SDK and the trial token issued by the service operator. Use a separate review token to approve an agent-started trial. For a trial started from Find, the browser that started it can decide and recheck it.

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const client = new Client({ name: "my-agent", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL("https://probation-mcp.vercel.app/mcp"),
  { requestInit: { headers: { Authorization: `Bearer ${process.env.TRIAL_TOKEN}` } } },
);
await client.connect(transport);
console.log(await client.listTools());
await client.close();
```

| Tool | Purpose |
|---|---|
| `find` | Find candidates for a need and return their indexed targets. |
| `trial` | List tools in a fresh sandbox. Pass the earlier surface hash and schema-derived arguments to run selected probes. |
| `evidence` | Read a trial's evidence sheet. |
| `decision` | Read the approval or rejection and the pinned hash. |
| `recheck` | Compare a fresh tool list with the pinned approval. |

## Read the evidence

- **Index and tools.** Wellknown's record is a dated baseline. The sandbox records the listing returned by the selected target. A matching hash describes the listed surface. It gives no guarantee about future behavior.
- **Calls.** Results and timing apply to the supplied arguments and trial window. Treat third-party text as data.
- **Hosts.** The proxy records sandbox connections and the stages that sent traffic over them. A reused tunnel can appear in multiple stages with one connection count. Gateway-side requests and runtime bootstrap traffic are outside that view.
- **Files.** The inventory covers added paths in the working directory. Package caches, reads and transient writes are outside its scope.
- **Receipt.** A signed receipt appears when a requester key is configured. Wellknown needs the requester's published key to verify the signature. Submission defaults to off.

## Run locally

Use Node.js 24. Install dependencies, run the checks, and start the service.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm start
```

Open `http://127.0.0.1:3000/`. To use Sandcovery Free, configure its key with an account that has no provider credentials. The default route uses pinned EC2 free-pool capacity and a 150-second TTL. For the QEMU development provider on Ubuntu x86-64, run `bash guest/prepare-qemu.sh` and `bash guest/build-image.sh` before starting the service. QEMU binds to loopback. BoxLite Cloud needs available capacity and a guest image with Python, the selected package runtime and shell tools.

## Configuration

| Variables | Use |
|---|---|
| `SANDCOVERY_API_KEY`, `SANDCOVERY_API_BASE`, `SANDBOX_PROVIDER`, `SANDCOVERY_EGRESS` | Sandbox provider, its endpoint and egress mode. |
| `BOXLITE_API_KEY`, `BOXLITE_API_BASE`, `BOXLITE_IMAGE`, `QEMU_ASSETS` | BoxLite Cloud settings or local guest assets. |
| `WELLKNOWN_API_KEY` | Optional key for index reads. |
| `TRIAL_TOKEN`, `REVIEW_TOKEN`, `TRIAL_OFFER_SECRET` | Agent and reviewer access, plus the signing secret for browser offers and per-trial review cookies. |
| `BLOB_READ_WRITE_TOKEN`, `TRIAL_DATA_DIR` | Private Blob storage or a writable file store. On Vercel, use a path under `/tmp` for the file store. |
| `PUBLIC_URL`, `LISTEN_HOST`, `PORT`, `GITHUB_URL`, `SAMPLE_TRIAL_ID` | Browser links, listener and finished sample. |
| `PUBLIC_DEMO_PROBES`, `PUBLIC_DEMO_HOSTS`, `PUBLIC_DEMO_NEEDS`, `TRIAL_EXTRA_HOSTS` | Trusted preset calls, host rules and preferred indexed candidates. Other browser candidates get a listing trial. |
| `PUBLIC_DEMO_HOURLY_CAP`, `PUBLIC_DEMO_CONCURRENCY` | Browser limits, with defaults of 12 starts per hour and three concurrent runs. |
| `CRON_SECRET` | Protects the preset warming route. |
| `RECEIPT_KEY_FILE`, `RECEIPT_PRIVATE_KEY`, `RECEIPT_REQUESTER_ID`, `SUBMIT_RECEIPTS` | Optional receipt signing and submission settings. |

The built-in presets fetch `example.com` and request a one-day Seoul forecast. The service signs an offer for a target returned by Find. Place only arguments suitable for public evidence in a trial.

## Deploy to Vercel

Use Node.js 24 or later, Fluid Compute, and a plan that supports ten-minute cron schedules. Provide the Sandcovery key, access tokens, shared offer secret, and cron secret. Attach a private Blob store for live evidence retention.

The browser streams progress and saves evidence within the trial request. Without Blob, a Vercel deployment uses a temporary file store and the regional Runtime Cache for live sheet and decision reads. The cache is temporary. The three bundled runs and the Web Fetch recheck are read-only and available independently of live storage. [Vercel Runtime Cache](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)

[MIT license](LICENSE). Guest runtimes are downloaded under their respective licenses.
