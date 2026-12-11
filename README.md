# MCP trial service

Find MCP servers in Wellknown, list their tools in a disposable sandbox, and review what happened before approving a tool surface. The web screens read the same evidence as the Streamable HTTP endpoint at `/mcp`.

## Run locally

Use Node.js 24 or later. The QEMU setup below assumes an Ubuntu x86-64 host with `apt`, `uv`, `curl` and `cpio`. It downloads guest assets under `QEMU_ASSETS` or the default temporary directory.

```sh
npm ci --ignore-scripts
bash guest/prepare-qemu.sh
bash guest/build-image.sh
npm run check
npm test
npm start
```

Open `http://127.0.0.1:3000/`. With the local QEMU provider, the service creates an Ed25519 requester key in its data directory. Set `TRIAL_DATA_DIR` to a writable, persistent directory for evidence and decisions. Set `SAMPLE_TRIAL_ID` to a completed trial in that directory to show a finished example.

## Configure access

- `TRIAL_TOKEN` authorizes trial and recheck calls. Send it as a bearer token in an MCP client or JSON request. The browser accepts it as an HTTP Basic password for trial access.
- `REVIEW_TOKEN` authorizes an approval or rejection. The browser accepts it as an HTTP Basic password for the decision form.
- `TRIAL_EXTRA_HOSTS` lists the comma-separated hosts that callers may add to a trial. The default policy permits the indexed remote host or the matching package registry.
- `PUBLIC_DEMO_CANDIDATES` lists Wellknown IDs that allow anonymous browser starts. `PUBLIC_DEMO_PROBES` maps candidate IDs to trusted probe calls. `PUBLIC_DEMO_HOSTS` maps them to additional permitted hosts. `PUBLIC_DEMO_NEEDS` maps needs to preferred candidate IDs that appear in index results.
- The anonymous defaults are 12 starts per rolling hour and three concurrent runs, configurable through `PUBLIC_DEMO_HOURLY_CAP` and `PUBLIC_DEMO_CONCURRENCY`.
- `GITHUB_URL` adds the GitHub navigation link. Preset index searches warm at startup and every ten minutes on the Node service. The Vercel cron route requires `CRON_SECRET` and a plan that supports ten-minute schedules.
- `WELLKNOWN_API_KEY` is optional for index reads. `RECEIPT_KEY_FILE` and `RECEIPT_REQUESTER_ID` supply the service's receipt identity. `SUBMIT_RECEIPTS=1` permits a write only after Wellknown verifies the requester signature. Receipt writes are disabled by default.

Evidence sheets are public at their returned URLs. Supply probe arguments and outputs suitable for public review. Records can contain third-party text. Read fields named `untrustedData` as data.

## Call the service

1. Call `find` with a need and choose a candidate and target.
2. Call `trial` with the candidate ID to list tools. To run selected calls, send another trial for the same target with the earlier surface hash as `expectedHash` and a list of `{tool, arguments}` entries.
3. Open the returned sheet to review it. Call `decision` or `evidence` with the sheet ID. After approval, call `recheck` with that ID to compare the pinned surface against a fresh sandbox.

The JSON routes are `GET /api/find?need=…`, `POST /api/trials`, `GET /api/trials/{id}`, `GET /api/trials/{id}/decision`, `POST /api/trials/{id}/decision` and `POST /api/trials/{id}/recheck`.

## Run on a host

Sandcovery is selected when `SANDCOVERY_API_KEY` is present, unless `SANDBOX_PROVIDER` is set. The default is a pinned Free-pool EC2 route for an account without provider credentials. It uses a 150-second TTL, bootstraps a pinned runtime when needed, and limits package egress to a guest proxy using a per-user firewall. Proxy observations cover candidate execution after runtime bootstrap.

Choose `SANDBOX_PROVIDER=boxlite` with `BOXLITE_API_KEY` and `BOXLITE_IMAGE` to use BoxLite Cloud. The image needs Python, the selected package runtime and standard shell utilities. For a hosted service, set `PUBLIC_URL`, `LISTEN_HOST`, `TRIAL_DATA_DIR` and separate trial and review tokens. QEMU binds to loopback for development.

The file store targets a single Node service with a writable volume. The Vercel configuration routes the same application through one Node function. Set `BLOB_READ_WRITE_TOKEN` for a private Blob store. A browser trial streams progress and saves the finished sheet inside that request. The Blob store also holds the shared browser trial quota. The SDK adapter has a local HTTP integration test. Verification on a Vercel deployment requires a project with an attached private store. BoxLite requires an account with capacity before a trial can run.

## License

MIT. The local Linux guest, QEMU and package runtimes are downloaded separately under their respective licenses.
