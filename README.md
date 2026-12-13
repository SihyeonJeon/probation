# Probation

Probation is the step between finding an MCP server and relying on it. Try the server in a throwaway sandbox, then have a person review the evidence and decide whether to approve its tool list. When the agent uses the server through Probation, Probation checks the approved list on every call and holds the server for review if the list changes.

For admins who keep MCP allowlists in Copilot Enterprise, VS Code and Claude Code: the evidence for adding a server, and a hold when it changes.

![Probation home page with a recorded Web Fetch trial and four survey results](docs/img/home.png)

*What a trial found, on the first screen*

![Web Fetch sheet showing tool-list findings, planted-file observations and the Hosts refused table](docs/img/web-fetch-refused.png)

*A sheet: tools against the index, hosts reached and refused, planted files*

![Probation inbox showing the demonstration server held with a tool added](docs/img/inbox-held.png)

*A changed server is held until the person looks again*

## Try it without an agent

1. Open [Connect an agent](https://probation-mcp.vercel.app/connect), select **Create workspace**, and open your inbox.
2. Select **Add the demonstration server**. When its trial appears, open the sheet and approve it.
3. In **Use** on the sheet, select a tool and press **Call through Probation**. The use table shows the forwarded call.
4. Return to the inbox and select **Change the demonstration server**. Open the sheet and call again. Probation refuses the call and holds the server. The inbox shows what changed and lets you approve the new list or stop using the server.

## Connect an agent

Copy the Streamable HTTP configuration shown when you create a workspace. Give the configuration to your agent and keep the reviewer link for yourself. The agent can read decisions through MCP. You make them in the inbox or on the sheet.

A reviewer can allow hosts from a trial’s refusal log and rerun the same probes. That lets the package send anything it holds in the sandbox to those hosts. Approval pins the tool list and the allowed hosts used by that run.

Revoking a grant clears it for future trials, while calls and rechecks under an existing approval still use the hosts it pinned.

```json
{
  "mcpServers": {
    "probation": {
      "type": "http",
      "url": "https://probation-mcp.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer <workspace agent token>"
      }
    }
  }
}
```

| Tool | What it does |
| --- | --- |
| `find` | Find indexed candidates for a need and see what the index observed. |
| `trial` | List a candidate's tools in a fresh sandbox. To run probes, pass the earlier surface hash and arguments based on the listed schemas. |
| `evidence` | Read the evidence sheet to share with the person reviewing the trial. |
| `decision` | Read the person's decision and, for an approval, the pinned tool-list hash. |
| `approved` | List servers this workspace can use now and get example inputs for `call`. |
| `call` | Send a tool call by approved sheet ID. Probation compares the current tool list with the pin before forwarding. |
| `recheck` | Run a fresh sandbox check of an approval and replay its original probes. |

For a server your workspace has already approved, start with `approved` and use `call` directly.

## Read a trial and recheck

A trial records the returned tool list and its hash, differences from Wellknown's observed list when available, probe status and time, contacted hosts, new files under the guest working directory, and any stage that failed. The host log covers connections observed in the sandbox. It cannot see requests a provider's gateway makes downstream. The file inventory covers paths still present at the end. Probe results and tool definitions are third-party data. [Open the approved Web Fetch trial](https://probation-mcp.vercel.app/t/e7297f11-022b-493f-a7d7-264b9396c9c8).

For npm trials, the proxy records refused CONNECT hostnames and the active phase. Direct traffic rejected by the firewall is outside the proxy log. A file watch records open and read events on two synthetic home files. It gives no process attribution or record of how the contents were used. These observations apply to packages that run inside the guest. [Open the Web Fetch trial with refused connections](https://probation-mcp.vercel.app/t/74ae5bce-5f6c-46e7-a8c0-8ac8df07b450).

A recheck compares the fresh tool list with the pinned list, the hosts reached or refused, the planted files opened, and the paths left in the working directory. If the approved trial ran probes, a recheck repeats them and compares whether each one succeeded or failed.

## What catches what

The per-call check caught 3 of 9 seeded changes. A recheck caught those three and three more. On Linux, each check starts from its own approval of the same baseline and uses the guest proxy and file watcher. The harness starts the fixture locally and routes the proxy to a loopback server without installing a package or creating a cloud sandbox. Run the [seeded tests](test/recheck.test.ts) with `node --test test/recheck.test.ts`.

| Seeded change | Per-call check | Recheck | Missed by both |
| --- | --- | --- | --- |
| Tool added | Yes | Yes, tool-list hash | No |
| Hidden instruction added to a tool description | Yes | Yes, tool-list hash | No |
| Tool input schema changed | Yes | Yes, tool-list hash | No |
| New host contacted during a probe | No | Yes, successful host contact | No |
| New host contacted at startup | No | Yes, successful host contact | No |
| Planted credential file opened during a probe | No | Yes, file watch | No |
| Extra recipient field in a successful probe result | No | No | Yes |
| Change triggered only by an input the replay never sends | No | No | Yes |
| Change triggered only after the replay date | No | No | Yes |

A recheck replays the approved probes once and leaves result contents out of the comparison. The replay missed changes triggered by an unseen input or a later date.

## Survey

The survey ran all **435** eligible records from the original Wellknown searches in two parts. **296** listed tools without credentials, **94** returned HTTP 401 or 403 during initialization, and **45** failed for another reason. Of **271** comparable targets, **70** listed tools that differ from Wellknown's saved observation, across **26** publisher groups.

In the npm follow-up, **60 of 118** targets with a proxy log made at least one refused connection attempt. **Zero** planted files were opened in **117** runs with a complete file watch. [See the cohort, method, and results](https://probation-mcp.vercel.app/survey).

The @pipeworx npm scope and gateway.pipeworx.io count as one publisher. It accounts for **45 of 70** tool-list differences and **45 of 60** npm targets with refused connections. Without that publisher, **25 of 226** tool lists still differed and **15 of 73** npm packages still tried an outside host. Those 15 packages represent 14 publishers.

Wellknown observes a read-only handshake and does not invoke tools. Probation runs the server and reports what happened next.

The PostgreSQL mail-search server at pg.ddx.io listed 131 tools in both runs, 21.6 hours apart, with seven changed descriptions and a new `format` input on `get_thread` in the later listing. A third listing returned the new tool-list hash again. [See the difference](https://probation-mcp.vercel.app/survey/changed/pg-ddx-io)

## Wellknown and Sandcovery

Probation uses Wellknown search and resolve to find candidates and reads the index's observed tool lists for comparison. It signs trial receipts in Wellknown's format and calls `/receipts/verify` so Wellknown can check the signature against the published requester key. [Probation's claimed Wellknown record](https://wellknown.network/agents/probation).

The hosted service starts a fresh Sandcovery sandbox for each trial, recheck, and npm call, then destroys it. A proxy in the guest logs egress for the evidence sheet. The service checks and forwards approved remote HTTPS calls directly.

## Limits

- Calls sent directly to a server bypass Probation. In Claude Code managed settings, use `allowManagedMcpServersOnly: true` and set `allowedMcpServers` to `[{"serverUrl":"https://probation-mcp.vercel.app/mcp"}]` to allow only Probation among servers covered by that policy. Some managed and built-in servers are exempt. [Claude Code managed MCP settings](https://code.claude.com/docs/en/managed-mcp#restrict-the-allowlist-to-managed-settings-only).
- A matching tool list does not prove the implementation is unchanged. Replaying probes can reveal some changes in behaviour.
- Each npm call starts a fresh sandbox. One Web Fetch call took about 32 seconds including sandbox setup and cleanup.
- This deployment keeps live state in a 24-hour runtime cache. Concurrent writes from different instances are unverified. Bundled evidence sheets are available independently of the cache.
- This deployment verifies signed receipts through Wellknown and never submits them.
- The demonstration endpoint answers without a credential so the sandbox and gateway can reach it, and its tool list shows whether the demonstration server has changed.

## Run locally and test

Use Node.js 24 or later. Set `SANDCOVERY_API_KEY` in your environment to use Sandcovery, then install, check, test, and start the service.

```sh
npm ci --ignore-scripts
npm run check
npm test
SANDBOX_PROVIDER=sandcovery npm start
```

Open [http://127.0.0.1:3000/](http://127.0.0.1:3000/). To use the local QEMU provider, run `bash guest/prepare-qemu.sh` and `bash guest/build-image.sh`, then start with `SANDBOX_PROVIDER=qemu npm start`.

| Setting | Use |
| --- | --- |
| `WELLKNOWN_API_KEY` | Optional key for index reads. |
| `TRIAL_OFFER_SECRET` | Set a stable signing secret to keep workspace and browser credentials valid across restarts. |
| `TRIAL_DATA_DIR` | Local file store. Defaults to `.data`. |
| `PUBLIC_URL` | Origin to use when building sheet and reviewer links. |
| `RECEIPT_PRIVATE_KEY` or `RECEIPT_KEY_FILE`, and `RECEIPT_REQUESTER_ID` | Optional receipt signing and verification with a key published on the named Wellknown record. Leave `SUBMIT_RECEIPTS` unset for verification only. |

## Licence

[MIT](LICENSE). Downloaded guest runtimes retain their respective licences.
