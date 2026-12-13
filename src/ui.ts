import { readFile } from "node:fs/promises";
import { SERVICE_NAME, destinations, difference, noDecisionMessage, probeSucceeded } from "./model.ts";
import type { Offer } from "./offer.ts";
import type { Snapshot, TrialInput, Target } from "./model.ts";
import type { Core, Decision, Recheck, SandboxLimit, Sheet } from "./core.ts";
import { hostGrantChangedSurface, hostsForReview, type Use, type Workspaces } from "./workspace.ts";

type DisplaySheet = NonNullable<Awaited<ReturnType<Core["get"]>>>;
type Hold = NonNullable<Awaited<ReturnType<Workspaces["reviewOptions"]>>["hold"]>;
type ReviewDisplay = { canReview?: boolean; recorded?: boolean; agentStarted?: boolean; recheck?: Recheck | null;
  use?: Use[]; callTools?: { name: string }[]; grantedHosts?: string[]; canReopen?: boolean; hold?: Hold };
type FollowUpCount = { label: string; targets: number; attempts: number };
type Interval = { min: number; median: number; max: number };
type DriftGroup = {
  count: number; outcomeChanged: number; transitions: Record<string,number>; infraChanged: number;
  bothListed: number; changed: number; added: number; removed: number; contractChanged: number; metadataOnly: number;
  publishers: Record<string,number>; hours: Interval; refusedCompared?: number; refusedChanged?: number;
  rechecks: { sampled: number; flippedBack: number; repeatedChange: number; differentAgain: number; unavailable: number };
};
type RemoteChange = {
  id: string; endpoint: string; beforeAt: string; afterAt: string; repeatedAt: string; hoursBetween: number; tools: number;
  beforeHash: string; afterHash: string; repeatedHash: string;
  untrustedData: { name: string; handle: string;
    changes: { name: string; before: number; after: number; addedProperties: string[] }[];
    retrieveContext: { before: string; after: string } };
};
type Survey = {
  sample: { count: number; date: string; needs: string[]; npmRerunCount?: number;
    parts?: { count: number; dateKst: string; finishDateKst: string }[] };
  metrics: { key: string; result: string; numerator: number; denominator: number }[];
  publisherExclusion?: { npmScope: string; remoteHost: string;
    tools: { different: number; compared: number }; refused: { targets: number; observed: number } };
  remoteChange?: RemoteChange;
  drift?: { dateKst: string; hours: Interval; groups: Record<"npm" | "remote",DriftGroup> };
  npmFollowUp?: { dateKst: string; count: number; proxyObserved: number; watchComplete: number;
    refusedTargets: number; attempts: number; opened: number; truncated: number;
    publishers: FollowUpCount[]; phases: FollowUpCount[]; hosts: FollowUpCount[] };
  trials: { id: string; name: string; handle: string | null; kind: "npm" | "remote"; outcome: string;
    indexTools: number | null; sandboxTools: number | null; hosts: string[] }[];
};
const name = SERVICE_NAME[0].toUpperCase() + SERVICE_NAME.slice(1);
const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g,
  symbol => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[symbol]!);
const quote = (value: unknown) => '<span class="quoted">' + escape(value) + '</span>';
const attr = (value: string) => encodeURIComponent(value);
const seconds = (ms: number) => (ms / 1000).toFixed(1) + " s";
const utc = (value: string) => escape(value.slice(0,16).replace("T"," ")) + " UTC";

const templates = new Map<string, Promise<string>>();
let surveyData: Promise<Survey | null> | undefined;
function survey() {
  return surveyData ??= readFile(new URL("../records/survey.json", import.meta.url), "utf8")
    .then(text => JSON.parse(text) as Survey, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
}
function load(path: string) {
  let file = templates.get(path);
  if (!file) {
    file = readFile(new URL("../views/" + path, import.meta.url), "utf8");
    templates.set(path, file);
  }
  return file;
}
async function template(path: string, values: Record<string,string>) {
  return (await load(path + ".html")).replace(/\{\{(\w+)\}\}/g, (_, key: string) => key === "name" ? name : values[key] ?? "");
}
export function stylesheet() { return load("styles.css"); }
export function browserScript() { return load("app.js"); }
const heading = (title: string, how?: string) => "<h2>" + title + "</h2>\n" + (how ? '<p class="how">' + escape(how) + "</p>\n" : "");
const cell = (label: string, value: string, css?: string, title?: string) =>
  '<td data-label="' + label + '"' + (css ? ' class="' + css + '"' : "") +
  (title ? ' title="' + escape(title) + '"' : "") + ">" + value + "</td>";
function table(labels: string[], body: string, numeric?: string | string[], css = "") {
  const numericLabels = [numeric].flat();
  return '<table class="stack' + (css ? " " + css : "") + '"><thead><tr>'  + labels.map(label =>
    "<th" + (numericLabels.includes(label) ? ' class="num"' : "") + ">" + label + "</th>").join("") +
    "</tr></thead><tbody>" + body + "</tbody></table>";
}
function status(sheet: Sheet | { target?: Sheet["target"] }) {
  return sheet.target?.kind === "remote" ? "remote endpoint" : sheet.target?.kind === "npm" ? "npm package" :
    sheet.target?.kind === "pypi" ? "PyPI package" : "";
}
function recordLink(handle: unknown, fallback: string) {
  return "https://wellknown.network/agents/" + attr(typeof handle === "string" ? handle : fallback);
}
function sheetName(sheet: Sheet) {
  return sheet.candidate.untrustedData.name ?? "Candidate name unavailable";
}
function hashShort(hash: string) { return hash.slice(0, 4) + "…" + hash.slice(-2); }
function resultPreview(value?: Snapshot) {
  return value ? '<p class="quoted">' + escape(value.preview) + '</p><span class="sub">' + value.bytes +
    ' bytes · sha256 <span title="' + escape(value.sha256) + '">' + escape(hashShort(value.sha256)) + '</span></span>' : "";
}
function failureSentence(failure: NonNullable<Sheet["failure"]>, diagnostic = "") {
  const { code, stage, status } = failure;
  return code === "authentication_required" ? "Server answered " + (status ?? 401) + " at " + (stage === "tools_list" ? "tools/list" : "initialize") + "." :
    stage === "install" && /(?:E404|404 Not Found)/i.test(diagnostic) ? "Install failed: a dependency returned 404." :
    stage === "index" ? "The index did not answer." : (failureText[code] ?? "The trial stopped during " + (stageNames[stage] ?? "sandbox execution")) + ".";
}
function failedProbe(sheet: Sheet) { return sheet.calls.items.find(call => !probeSucceeded(call.status)); }
function pageHost(url: unknown) {
  if (typeof url !== "string") return;
  try { return new URL(url).hostname || undefined; } catch { return; }
}
function extraContactedHosts(sheet: Sheet) {
  const defaults = sheet.target ? new Set(destinations(sheet.target, [])) : new Set();
  return (sheet.network.items ?? []).map(hit => hit.host).filter(host => !defaults.has(host));
}
function recentFinding(sheet: Sheet) {
  if (sheet.failure && !sheet.surface) return { text: failureSentence(sheet.failure, sheet.untrustedData?.diagnostic), css: "differs" };
  const failed = failedProbe(sheet);
  if (failed) return { text: failed.tool + " returned " + failed.status + ".", css: "differs" };
  const shortened = sheet.calls.items.find(call => probeSucceeded(call.status) && call.status.endsWith("_output_omitted") && call.summary);
  if (shortened?.summary) return { text: shortened.tool + " returned " + Math.round(shortened.summary.bytes / 1000) +
    " kB; the stored preview is shortened.", css: "agrees" };
  const diff = sheet.difference;
  if (diff && diff.indexedOnly.length) return { text: diff.indexedOnly.length + " indexed tools were missing from the trial.", css: "differs" };
  if (diff && (diff.trialOnly.length || diff.changed.length)) return { text: "Tools differ from the index.", css: "differs" };
  const requested = new Set(sheet.calls.items.map(call => pageHost(call.arguments?.url)).filter(Boolean));
  if (requested.size && extraContactedHosts(sheet).some(host => !requested.has(host))) {
    return { text: "Contacted a host beyond the page asked for.", css: "differs" };
  }
  if (diff) return { text: "Tools match the index.", css: "agrees" };
  return { text: "The server listed " + (sheet.surface?.untrustedData.tools.length ?? 0) + " tools.", css: undefined };
}
const homeRecordId = "74ae5bce-5f6c-46e7-a8c0-8ac8df07b450";
export const remoteChangePath = "/survey/changed/pg-ddx-io";
const observationScope = "Wellknown observes a read-only handshake and does not invoke tools. Probation runs the server and reports what happened next.";
const signedReceiptPath = (sheet: Sheet) =>
  "signed" in sheet.receipt && sheet.receipt.signed ? "/t/" + attr(sheet.id) + "/receipt.json" : undefined;

function publisherDisclosure(report: Survey) {
  const scope = report.publisherExclusion;
  const different = report.metrics.find(metric => metric.key === "different");
  const follow = report.npmFollowUp;
  if (!scope || !different || !follow) return "";
  return "The " + scope.npmScope + " npm scope and " + scope.remoteHost + " count as one publisher. It accounts for " +
    (different.numerator - scope.tools.different) + " of " + different.numerator + " tool-list differences and " +
    (follow.refusedTargets - scope.refused.targets) + " of " + follow.refusedTargets + " npm targets with refused connections. " +
    "Without that publisher, " + scope.tools.different + " of " + scope.tools.compared + " tool lists still differed and " +
    scope.refused.targets + " of " + scope.refused.observed + " npm packages still tried an outside host.";
}

function homeStats(report: Survey) {
  const auth = report.metrics.find(metric => metric.key === "auth");
  const different = report.metrics.find(metric => metric.key === "different");
  const follow = report.npmFollowUp;
  const drift = report.drift;
  if (!auth || !different || !follow || !drift) return "";
  const hours = Math.round(drift.hours.min) + " to " + Math.round(drift.hours.max);
  const stats = [
    [auth.numerator, auth.denominator, "indexed servers asked for credentials before listing a tool"],
    [different.numerator, different.denominator, "listed tools that differ from Wellknown's saved observation"],
    [follow.refusedTargets, follow.proxyObserved, "npm packages tried a host outside the npm registry while only listing tools"],
    [drift.groups.remote.contractChanged, drift.groups.remote.bothListed,
      "remote servers changed tool descriptions or schemas within " + hours + " hours"],
  ];
  return '<div class="stats">' + stats.map(([n,total,label]) => '<div><p class="n">' + n + " of " + total +
    '</p><p class="l">' + escape(label) + '</p></div>').join("") + '</div><p class="note">' +
    escape(publisherDisclosure(report)) + ' <a href="/survey">Method and every server</a></p><p class="note">' +
    escape(observationScope) + '</p><p class="note">In a seeded test of nine server changes, the per-call check and a recheck caught 6.</p>';
}

export async function renderHome(core: Core, host: string, github?: string) {
  const report = await survey();
  const sample = core.archived(homeRecordId) ? await core.get(homeRecordId) : null;
  let recordedCard = "";
  if (sample?.state === "finished") {
    const { findings } = sheetFindings(sample);
    const receiptPath = signedReceiptPath(sample);
    if (receiptPath) findings.push(findingLine("Signed in Wellknown's receipt format.",
      '<a href="' + receiptPath + '">Receipt JSON</a>',""));
    const change = report?.remoteChange;
    const changeNote = change ? '<p class="note">Changed overnight: a PostgreSQL mail-search server rewrote ' +
      change.untrustedData.changes.length + " of its " + change.tools + " tool descriptions and added a parameter within " +
      Math.ceil(change.hoursBetween) + ' hours. <a href="' + remoteChangePath + '">See the difference</a></p>' : "";
    recordedCard = '<aside class="card"><p class="facts">Recorded trial · ' + escape(sheetName(sample)) +
      (sample.target && sample.target.kind !== "remote" ? " " + escape(sample.target.version) : "") + " · " +
      escape(sample.startedAt.slice(0,10)) + '</p>' + findingsList(findings) +
      '<p class="note"><a href="/t/' + attr(sample.id) + '">Open this sheet</a></p>' + changeNote + "</aside>";
  }
  const recent = await core.list();
  const names = new Map(recent.filter(sheet => sheet.candidate.untrustedData.name).map(sheet => [sheet.candidateId, sheetName(sheet)]));
  const rows = await Promise.all(recent.map(async sheet => {
    const decision = (await core.decision(sheet.id)).decision;
    const finding = recentFinding(sheet);
    const decisionText = decision ? decision.decision === "approve" ? "Approved" : "Rejected" :
      !canApproveSheet(sheet) ? "Could not be tried" : core.archived(sheet.id) ? "Recorded trial" : "Awaiting a decision";
    return '<tr class="row-link">' + cell("Candidate", '<a href="/t/' + attr(sheet.id) + '">' + quote(names.get(sheet.candidateId) ?? sheetName(sheet)) +
      '</a><span class="sub">' + escape(status(sheet)) + (sheet.target && sheet.target.kind !== "remote" ? ", version " + quote(sheet.target.version) : "") + "</span>") +
      cell("Need", escape(sheet.need?.trim() || "Unavailable")) + cell("Finding", escape(finding.text), finding.css) +
      cell("Decision", decisionText) +
      cell("Run time", seconds(sheet.timeline.sandboxMs), "num") + "</tr>";
  }));
  const trials = rows.length ? '<h2 id="trials">Recent trials</h2>' +
    table(["Candidate", "Need", "Finding", "Decision", "Run time"], rows.join(""), "Run time") : "";
  return template("home", { endpoint: escape(host + "/mcp"), recordedCard,
    stats: report ? homeStats(report) : "", trials, github: gitHub(github) });
}

function gitHub(url?: string) { return url ? '<a href="' + escape(url) + '">GitHub</a>' : ""; }

const gateCall = "Probation checks the approved tool list on every call it forwards.";
const gateScope = gateCall + " Calls sent another way are outside this check, and a matching list can miss implementation changes that replaying a probe may reveal.";

export async function renderConnect(origin: string, github?: string, credentials?: {agent:string; review:string}, npmEnabled?: boolean) {
  const config = credentials && JSON.stringify({ mcpServers: {
    probation: { type: "http", url: origin + "/mcp", headers: { Authorization: "Bearer " + credentials.agent } },
  } }, null, 2);
  const managed = JSON.stringify({ allowManagedMcpServersOnly:true, allowedMcpServers:[{serverUrl:origin+"/mcp"}] },null,2);
  const content = '<h1 class="sheet">Connect an agent</h1>' +
    '<p class="how">Create a workspace for your agent. It can trial servers and call those you approve through Probation. You decide in your inbox.</p>' +
    '<p class="how">' + gateCall + ' Calls sent another way are outside this check. ' +
      'In our seeded test the per-call check caught 3 of 9 changes and a recheck caught 3 more, missing changes triggered by an unseen input or a later date. ' +
      '<a href="https://github.com/SihyeonJeon/probation#what-catches-what">See what each check caught and missed</a>.</p>' +
    '<p class="how">' + (npmEnabled ? "Each npm call starts a fresh sandbox. A Web Fetch call took about 32 seconds." : "Use through Probation is limited to remote endpoints.") + '</p>' +
    (credentials ? '<h2>Agent token</h2><p class="s">Give this token to your agent. This page shows it once.</p><pre class="connect" id="agent-token">' +
      escape(credentials.agent) + '</pre><h2>MCP client configuration</h2><p class="s">Give this configuration to your agent or add it to its MCP client.</p><pre class="connect" id="agent-config">' + escape(config) +
      '</pre><h2>Claude Code managed allowlist</h2><p class="s">Put this in a managed settings source to allow only Probation among servers Claude Code checks against the allowlist. Some managed and built-in servers are exempt. <a href="https://code.claude.com/docs/en/managed-mcp">See Claude Code’s managed MCP documentation</a>.</p><pre class="connect">' +
      escape(managed) + '</pre><h2>Reviewer link</h2><p class="s">Keep this link yourself to open your inbox from another browser. Anyone with it can decide for this workspace.</p>' +
      '<pre class="connect"><a id="reviewer-link" href="' + escape(origin + "/inbox#review=" + credentials.review) + '">' +
      escape(origin + "/inbox#review=" + credentials.review) + '</a></pre><p class="how"><a href="/inbox">Open your inbox</a></p>' :
      '<form method="post" action="/connect"><button class="primary" type="submit">Create workspace</button></form><p class="how"><a href="/inbox">Open your inbox</a></p>');
  return template("sheet", { content, github: gitHub(github) });
}

function changeText(old: Parameters<typeof difference>[0], current: Parameters<typeof difference>[1]) {
  const diff = difference(old,current);
  return ([["Added",diff.trialOnly],["Removed",diff.indexedOnly],["Changed",diff.changed.map(tool => tool.name)]] as const)
    .filter(([,names]) => names.length).map(([label,names]) => " " + label + ": " + names.map(quote).join(", ") + ".").join("");
}

function holdForm(id: string, hash: string) {
  return '<form class="decision" method="post" action="/inbox/hold">' +
    '<input type="hidden" name="id" value="' + escape(id) + '"><input type="hidden" name="hash" value="' + escape(hash) +
    '"><div class="actions"><button class="primary" name="action" value="approve">Approve the new surface</button>' +
    '<button class="plain" name="action" value="stop">Stop using</button></div></form>';
}

type Inbox = Awaited<ReturnType<Workspaces["inbox"]>>;
export async function renderInbox(entries: Inbox | null, github?: string) {
  const title = '<h1 class="sheet">Probation inbox</h1>';
  if (!entries) return template("sheet", { github:gitHub(github), content:title +
    '<p class="s" id="review-open">Open your reviewer link to enter your inbox. You can <a href="/connect">create a workspace</a> to get a link.</p>' });
  const format = (label:string, selected: Inbox) => {
    const rows = selected.map(row => {
      const pinned = row.pin ? '<td data-label="Pinned surface" class="mono" title="' + escape(row.pin.hash) + '">' +
        escape(hashShort(row.pin.hash)) + '</td>' : cell("Pinned surface","—","mono");
      const last = row.uses.findLast(use => use.surface !== "unchecked");
      const review = row.state === "held" && row.pin && row.held ?
        '<div class="sub">' + changeText(row.pin.tools,row.held.tools) + '</div>' + holdForm(row.id,row.held.hash) : "";
      return '<tr>' + cell("Trial",'<a href="/t/' + attr(row.id) + '">' + escape(row.name) + '</a><br><span class="facts">' +
        escape(status(row) + " · " + row.startedAt.slice(11,16) + " UTC · " + row.probeStatus) + '</span>') +
        pinned + cell("Last gateway check",last ? utc(last.at) + " · " + escape(last.surface) : "—") +
        cell("State",escape(row.hasSurface ? row.state : row.failure ? failureSentence(row.failure,row.diagnostic) : "No tool surface returned.") + review,
          !row.hasSurface || row.state === "held" ? "differs" : row.state === "in use" ? "agrees" : "") + '</tr>';
    });
    return heading(label) + (rows.length ? table(["Trial","Pinned surface","Last gateway check","State"],rows.join("")) :
      '<p class="s">No trials in this section.</p>');
  };
  const content = title + '<p class="how">Open a trial to decide whether your agent can use it through Probation.</p>' +
    (entries.length ? "" : '<p class="s">No agent at hand? Start a trial from the <a href="/">home page</a> in this browser. It lands in this inbox, and after you approve it you can call the server from its sheet.</p>') +
    format("Awaiting a decision",entries.filter(row => row.hasSurface && row.state === "waiting")
      .sort((a,b) => Number(b.probed)-Number(a.probed) || b.at.localeCompare(a.at))) +
    format("Approved servers",entries.filter(row => row.hasSurface && (row.state === "in use" || row.state === "held"))) +
    format("Rejected or stopped",entries.filter(row => row.hasSurface && (row.state === "rejected" || row.state === "stopped"))) +
    format("Could not be tried",entries.filter(row => !row.hasSurface)) +
    '<p class="s">Probation\'s own demonstration server has a tool list you can change, so you can see a call held.</p>' +
    (entries.some(row => row.candidateId === "ag_probationdemo") ?
      '<form method="post" action="/inbox/demo-change"><button class="plain" type="submit">Change the demonstration server</button></form>' :
      '<form method="post" action="/inbox/demo-add"><button class="plain" type="submit">Add the demonstration server</button></form>');
  return template("sheet",{ content, github:gitHub(github) });
}

function useTable(id: string, items: Use[], tools?: ReviewDisplay["callTools"]) {
  const form = tools?.length ?
    '<p class="s">Send one call the way your agent would. The tool list is checked against your approval first.</p>' +
    '<form class="decision use-form" method="post" action="/t/' + attr(id) + '/call"><select name="tool" aria-label="Tool">' +
    tools.map(tool => '<option value="' + escape(tool.name) + '">' + escape(tool.name) + '</option>').join("") +
    '</select><textarea name="arguments" aria-label="Arguments">{}</textarea>' +
    '<button class="plain" type="submit">Call through Probation</button></form>' : "";
  const sharedDate = items.length && items.every(use => use.at.slice(0,10) === items[0].at.slice(0,10))
    ? items[0].at.slice(0,10) : undefined;
  const rows = [...items].reverse().map(use => {
    const surface = use.refusal === "held" ? "held" : use.surface;
    const outcome = use.status === "pending" ? "Pending" : use.forwarded ? "Forwarded" : "Refused";
    const detail = use.forwarded ? (/^(?:tool|rpc)_error(?:_output_omitted)?$/.test(use.status) ? "tool returned an error" : "") :
      surface === "changed" ? "surface changed" : use.refusal ?? (surface === "unavailable" ? "surface check unavailable" : "");
    const location = use.location === "service" ? "checked by Probation" : use.location === "sandbox" ? "checked in a sandbox" : "";
    const note = [detail,location].filter(Boolean).join(" · ");
    const date = sharedDate ? "" : '<span class="sub">' + escape(use.at.slice(0,10)) + "</span>";
    return '<tr>' + cell("Time",escape(use.at.slice(11,19)) + " UTC" + date,"mono",use.at) +
      cell("Tool",escape(use.tool),"mono") +
      cell("Surface",escape(surface),surface === "matches" ? "agrees" : surface === "changed" || surface === "held" ? "differs" : "") +
      cell("Outcome",outcome + (note ? '<span class="sub">' + escape(note) + '</span>' : "")) +
      cell("Duration",seconds(use.ms),"num") + cell("Arguments",resultPreview(use.untrustedData.arguments)) +
      cell("Result",use.forwarded ? resultPreview(use.untrustedData.result) : "") + '</tr>';
  });
  const date = sharedDate ? '<p class="s">' + escape(sharedDate) + ' UTC</p>' : "";
  const body = items.length ? date + table(["Time","Tool","Surface","Outcome","Duration","Arguments","Result"],rows.join(""),"Duration","use-table")
    : '<p class="s">No calls through Probation yet.</p>';
  return '<section aria-labelledby="use"><h2 id="use">Use</h2><p class="how">' + gateScope + '</p>' + form + body + '</section>';
}

function driftSection(drift: NonNullable<Survey["drift"]>, publisherHost?: string) {
  const { npm, remote } = drift.groups;
  const atGateway = publisherHost ? remote.publishers[publisherHost] : undefined;
  const fraction = (value: number, total: number) => total ? value + " / " + total : "—";
  const gap = (value: Interval) => [value.min,value.median,value.max].map(hours => hours.toFixed(1)).join(" / ");
  const pair = (label: string, value: (group: DriftGroup) => string | number) => [label,value(npm),value(remote)];
  const outcomes = [["listed","Listed tools"],["auth","Authentication required"],["failed","Other failure"]] as const;
  const changes = outcomes.flatMap(([from, label]) => outcomes
    .filter(([to]) => to !== from && (npm.transitions[from+"_"+to] || remote.transitions[from+"_"+to]))
    .map(([to, next]) => pair(label + " → " + next, group => group.transitions[from+"_"+to])));
  const rows = [
    pair("Trials repeated", group => group.count),
    pair("Hours between runs, minimum / median / maximum", group => gap(group.hours)),
    pair("Listing outcome changed", group => fraction(group.outcomeChanged,group.count)),
    ...changes,
    pair("Outcome changes with a sandbox or service failure", group => fraction(group.infraChanged,group.outcomeChanged)),
    pair("Listed tools both times", group => fraction(group.bothListed,group.count)),
    pair("Tool surface hash differed", group => fraction(group.changed,group.bothListed)),
    pair("Tools added", group => fraction(group.added,group.changed)),
    pair("Tools removed", group => fraction(group.removed,group.changed)),
    pair("Same tool name with a changed description or schema", group => fraction(group.contractChanged,group.changed)),
    pair("Only titles or annotations changed", group => fraction(group.metadataOnly,group.changed)),
    pair("Publisher groups with a different surface", group => Object.keys(group.publishers).length),
    pair("Immediately listed a third time", group => fraction(group.rechecks.sampled,group.changed)),
    pair("Third listing returned to the original surface", group => fraction(group.rechecks.flippedBack,group.rechecks.sampled)),
    pair("Third listing repeated the new surface", group => fraction(group.rechecks.repeatedChange,group.rechecks.sampled)),
    pair("Third listing returned another surface", group => fraction(group.rechecks.differentAgain,group.rechecks.sampled)),
    pair("Third listing yielded no surface", group => fraction(group.rechecks.unavailable,group.rechecks.sampled)),
    ["Set of refused hosts changed",fraction(npm.refusedChanged ?? 0,npm.refusedCompared ?? 0),"—"],
  ];
  return heading("Listed again " + Math.round(drift.hours.min) + " to " + Math.round(drift.hours.max) + " hours later", "On " + drift.dateKst + " KST, we repeated initialize and tools/list against the same targets in Sandcovery Free, without credentials or probe calls. " +
    "The time between runs was " + drift.hours.min.toFixed(2) + " to " + drift.hours.max.toFixed(2) + " hours, with a median of " + drift.hours.median.toFixed(2) + ". " +
    "We compared each run with its earlier sandbox listing. npm package versions were pinned, dependency resolution could vary, and the registry was the only allowed host. " +
    "Added tools, removed tools and changed fields can overlap. For a sample of targets with changed hashes, at most one per publisher group, we ran a third listing immediately. " +
    "The npm refusal comparison uses the earlier follow-up and complete proxy logs. Direct traffic rejected by the firewall is outside that view." +
    (atGateway ? " Of " + remote.changed + " changed remote servers, " + atGateway + " used " + publisherHost + "." : "")) +
    table(["Result", "npm", "Remote"], rows.map(([label,npm,remote]) => "<tr>" + cell("Result",escape(label)) +
      cell("npm",escape(npm),"num") + cell("Remote",escape(remote),"num") + "</tr>").join(""), ["npm","Remote"]);
}

export async function renderSurvey(github?: string) {
  const report = await survey();
  if (!report) return null;
  const { sample, metrics, trials } = report;
  const totals = table(["Result", "Servers", "Share"], metrics.map(metric => "<tr>" +
    cell("Result", escape(metric.result)) + cell("Servers", metric.numerator + " / " + metric.denominator, "num") +
    cell("Share", metric.denominator ? (100 * metric.numerator / metric.denominator).toFixed(1) + "%" : "", "num") + "</tr>").join(""), ["Servers", "Share"]);
  const candidates = table(["Candidate", "Runs as", "Outcome", "Index tools", "Sandbox tools", "Hosts"], trials.map(row =>
    "<tr>" + cell("Candidate", '<a href="' + escape(recordLink(row.handle, row.id)) + '">' + escape(row.name) + "</a>") +
    cell("Runs as", row.kind === "npm" ? "npm package" : "remote endpoint") + cell("Outcome", escape(row.outcome)) +
    cell("Index tools", escape(row.indexTools), "num") + cell("Sandbox tools", escape(row.sandboxTools), "num") +
    cell("Hosts", escape(row.hosts.join(", ")), "mono") + "</tr>").join(""), ["Index tools", "Sandbox tools"], "survey-servers");
  const follow = report.npmFollowUp;
  const followUp = follow ? (() => {
    const phases = follow.phases.map(row => ({ ...row, label: stageNames[row.label] ?? row.label }));
    const rows = [
      { label: "Had a refused connection attempt", targets: follow.refusedTargets + " / " + follow.proxyObserved, attempts: follow.attempts },
      { label: "Opened a planted credential file", targets: String(follow.opened), attempts: null },
      ...([["Publisher group", follow.publishers], ["Phase", phases], ["Host", follow.hosts]] as const)
        .flatMap(([group, entries]) => entries.map(row => ({ ...row, label: group + " · " + row.label }))),
    ];
    return heading("npm follow-up", "On " + follow.dateKst + " KST, we ran the same " + follow.count +
      " npm targets in registry-only Sandcovery Free sandboxes and sent initialize and tools/list without credentials. " +
      "A proxy log was available for " + follow.proxyObserved + " runs. Direct traffic rejected by the firewall is outside this view. " +
      "The file watch covered both planted home files from server start through listing in " + follow.watchComplete + " runs. " +
      "It records open and read events without identifying the process. Host and phase counts can overlap." +
      (follow.truncated ? " The refusal log reached its limit in " + follow.truncated + " runs." : "")) +
      table(["Result", "Targets", "Attempts"], rows.map(row => "<tr>" + cell("Result", escape(row.label)) +
        cell("Targets", escape(row.targets), "num") + cell("Attempts", escape(row.attempts), "num") + "</tr>").join(""), ["Targets", "Attempts"]);
  })() : "";
  const correction = sample.npmRerunCount ?
    " We reran " + sample.npmRerunCount + " npm trials after a file-size limit in Probation's own sandbox stopped their installs." : "";
  const parts = sample.parts?.map(part => part.count + " on " + part.dateKst +
    (part.finishDateKst === part.dateKst ? "" : " through " + part.finishDateKst));
  const coverage = parts?.length === 2
    ? " We ran all eligible records from those search results in two parts, " + andList(parts) + " (Korea Standard Time)."
    : "";
  const method = "On " + sample.date + " UTC, we requested up to 40 live MCP results per need from Wellknown for " + andList(sample.needs) +
    ". We took distinct results in round-robin search order, favored npm when available, and ran initialize and tools/list without credentials in Sandcovery Free under the default host allowlist." +
    coverage + correction +
    " The npm allowlist permits only the npm registry." +
    " A package that loads its tool list from another host therefore lists fewer tools here than it would with that host allowed." +
    (follow ? " The original pass logged successful host contacts. We ran the " + follow.count + " npm targets again on " +
      follow.dateKst + " KST with refused attempts logged." : " The proxy logs successful host contacts and omits refused attempts.") +
    " Publisher groups use the npm scope, the package name for unscoped npm packages, or the remote hostname.";
  const disclosure = publisherDisclosure(report);
  return template("survey", { count: String(sample.count), method: escape(method), totals, followUp,
    publisherNote: disclosure ? '<p class="note">' + escape(disclosure) + '</p>' : "",
    observationScope: escape(observationScope),
    drift: report.drift ? driftSection(report.drift,report.publisherExclusion?.remoteHost) : "", candidates, github: gitHub(github) });
}

export async function renderRemoteChange(github?: string) {
  const change = (await survey())?.remoteChange;
  if (!change) return null;
  const { name, handle, changes, retrieveContext } = change.untrustedData;
  const rows = changes.map(tool => '<tr>' + cell("Tool",quote(tool.name),"mono") +
    cell("Before (characters)",String(tool.before),"num") + cell("After (characters)",String(tool.after),"num") +
    cell("Input schema",tool.addedProperties.length ? "Added " + andList(tool.addedProperties.map(quote)) : "Unchanged") + '</tr>');
  const content = '<h1 class="sheet">Tool descriptions changed at pg.ddx.io</h1>' +
    '<p class="facts"><a href="' + escape(recordLink(handle,change.id)) + '">' + escape(name) + '</a> · ' + quote(change.endpoint) + '</p>' +
    '<p class="how">The server listed ' + change.tools + " tools at " + utc(change.beforeAt) + " and again at " +
    utc(change.afterAt) + ", " + change.hoursBetween.toFixed(1) + " hours later. The tool names stayed the same. A third listing at " +
    utc(change.repeatedAt) + " returned the newer tool-list hash.</p>" +
    heading("Changed tools") + table(["Tool","Before (characters)","After (characters)","Input schema"],rows.join(""),
      ["Before (characters)","After (characters)"]) +
    '<p class="how">Tool descriptions are text an agent may read as instructions, and these listings give no evidence of bad intent or a notice to anyone who approved the earlier text.</p>' +
    '<p class="how">With the December 12 tool list approved, Probation would have refused the next call that saw the newer list and held the server for review, naming all seven changed tools.</p>' +
    heading("retrieve_context descriptions", "Third-party text shown as data.") +
    '<p class="facts">Before · ' + utc(change.beforeAt) + '</p><pre class="connect">' + escape(retrieveContext.before) + '</pre>' +
    '<p class="facts">After · ' + utc(change.afterAt) + '</p><pre class="connect">' + escape(retrieveContext.after) + '</pre>';
  return template("sheet", { content, github: gitHub(github) });
}

export async function renderFind(need: string, github?: string, recorded: Sheet[] = [], signOffer?: (offer: Offer) => string) {
  const examples = [...new Map(recorded.filter(sheet => sheet.target).map(sheet => [sheet.candidateId,sheet])).values()];
  const matches = (sheet: Sheet) => Number(sheet.need?.toLowerCase() === need.toLowerCase());
  const rows = examples.sort((a,b) => matches(b) - matches(a)).map(sheet => {
    const token = signOffer?.({candidateId:sheet.candidateId, need, name:sheetName(sheet).slice(0,200), target:sheet.target!});
    const link = token ? "/trial?" + new URLSearchParams({candidate:sheet.candidateId,offer:token}) : undefined;
    return "<tr>" + cell("Candidate", quote(sheetName(sheet))) + cell("Runs as", escape(status(sheet))) +
      cell("Recorded trial", '<a href="/t/' + attr(sheet.id) + '">Open sheet</a>') +
      cell("Trial", link ? '<a href="' + escape(link) + '">Run a trial</a>' : "") + "</tr>";
  }).join("");
  return template("find", { need: escape(need), github: gitHub(github),
    discovery: '<p class="facts" data-wait>Waiting for the index. <span>0 s</span></p>' +
      (rows ? heading("Recorded candidates", "Examples shown while the index searches.") +
        table(["Candidate","Runs as","Recorded trial","Trial"],rows,undefined,"candidates") : "") });
}

export function findFragment(need: string, data: Awaited<ReturnType<Core["find"]>>, signOffer: (offer: Offer) => string) {
  const saved = data.state !== "ok" ? data.lastSaved : null;
  const display = data.state === "ok" ? data : saved?.data;
  if (!display) return '<p class="facts">' + escape(data.state === "ok" ? "" : data.message) + "</p>";
  const rows = display.candidates.map(candidate => {
    const body = candidate.untrustedData;
    const publication = body.declared?.publisher?.name ?? body.declared?.publisherName;
    const type = candidate.targets[0]?.kind;
    const observations = candidate.authenticationBoundary ? "Authentication required, tools never seen" :
      candidate.observedToolCount !== null ? candidate.observedToolCount + " tools seen" : "";
    const foundStatus = typeof candidate.status === "string" ? quote(candidate.status) : "";
    const checks = candidate.reliability30d;
    const changes = candidate.toolSurfaceChanges;
    const offer = type ? signOffer({ candidateId: candidate.id, need, target: candidate.targets[0],
      name: String(body.name ?? "Candidate name unavailable").slice(0,200) }) : "";
    const link = "/trial?" + new URLSearchParams({ candidate: candidate.id, offer });
    return "<tr>" + cell("Candidate", '<a href="' + escape(recordLink(candidate.handle, candidate.id)) + '">' +
      quote(body.name ?? candidate.id) + '</a><span class="sub">' + quote(publication) + "</span>") +
      cell("Runs as", type === "npm" ? "npm package" : type === "pypi" ? "PyPI package" : type === "remote" ? "remote endpoint" : "") +
      cell("Observed status", [foundStatus, observations].filter(Boolean).join(", ")) +
      cell("30-day checks", typeof checks?.okCount === "number" && typeof checks?.probes === "number" ? checks.okCount + " of " + checks.probes : "", "num") +
      cell("Tool changes", changes === null ? "" : String(changes), changes ? "num differs" : "num") +
      "<td>" + (type ? '<a href="' + escape(link) + '">Run a trial</a>' : "") + "</td></tr>";
  });
  const facts = data.state === "ok" ? (typeof display.total === "number" ? display.total + " records in the index · " : "") +
    "showing " + rows.length + " · index answered in " + seconds(display.timeMs)
    : escape(data.message) + (saved ? " Last saved answer on " + utc(saved.at) + "." : "");
  return '<p class="facts">' + facts + "</p>" + (rows.length ?
    heading("What the index says", "Declared values come from each publisher. Observed values are Wellknown's own checks. Neither shows what a server does when called. A trial does.") +
    table(["Candidate", "Runs as", "Observed status", "30-day checks", "Tool changes", ""], rows.join(""), undefined, "candidates") : "");
}

const stageNames: Record<string,string> = {
  sandbox_ready: "Sandbox ready", install: "Package install", start: "Server start", initialize: "Initialize",
  tools_list: "tools/list", probe: "Probe calls", cleanup: "Sandbox cleanup", index: "Index lookup", sandbox_start: "Sandbox start",
  runtime_bootstrap: "Guest runtime", sandbox_upload: "Stage inputs", sandbox_exec: "Run the probe",
  sandbox_network: "Configure guest network", sandbox_storage: "guest storage setup",
  destroyed: "Sandbox destroyed", sandbox: "Sandbox",
  endpoint_reached: "endpoint reached", runtime_ready: "guest runtime ready",
};
const failureText: Record<string,string> = {
  authentication_required: "Authentication required", deadline: "Deadline reached", no_guest_report: "Guest report unavailable",
  command_unavailable: "Command unavailable", server_exited: "Server exited", install_failed: "Package install failed",
  target_unavailable: "Indexed target unavailable", target_not_indexed: "Target absent from the index", prior_surface_required: "Prior tool surface required",
  surface_mismatch: "Tool surface changed before calls", destroy_failed: "Sandbox cleanup failed", provider_http_error: "Sandbox provider returned an error",
};
function andList(values: string[]) {
  return values.length < 2 ? values.join("") : values.slice(0,-1).join(", ") + " and " + values.at(-1);
}
function stageRow(title: string, ms?: number, css?: string) {
  return "<li" + (css ? ' class="' + css + '"' : "") + "><span>" + escape(title) +
    '</span><span class="t">' + (ms === undefined ? "" : seconds(ms)) + "</span></li>";
}
function title(name: unknown, target?: Target) {
  return escape(name ?? "Trial") + (target ? ", trial of " + status({ target }) +
    (target.kind === "remote" ? "" : " " + escape(target.version)) : "");
}
function running(sheet: Extract<DisplaySheet,{state:"running"}>) {
  const stage = (key: string) => sheet.stages.findLast(item => item.name === key)?.ms;
  const marks: [string, number | undefined][] = [
    ["Sandbox ready", stage("sandbox_ready")],
    ["Guest runtime ready", stage("runtime_ready") ?? stage("sandbox_network")],
    [sheet.target?.kind === "remote" ? "Endpoint reached" : "Package installed",
      stage(sheet.target?.kind === "remote" ? "endpoint_reached" : "initialize")],
    ["Server answered initialize", stage("tools_list")],
    ["tools/list answered", stage("call_0") ?? stage("probe")],
    ...sheet.calls.map((call, index): [string, number | undefined] => [
      call.tool + " returned", stage("call_done_" + index),
    ]),
    ["Sandbox destroyed", stage("destroyed")],
  ];
  const cursor = marks.findIndex(([, elapsed]) => elapsed === undefined);
  const rows = marks.map(([label, elapsed], i) => stageRow(label, i === cursor ?
    Math.max(0, Date.now() - Date.parse(sheet.startedAt)) : elapsed,
    i === cursor ? "now" : elapsed === undefined ? "pending" : undefined)
      .replace(i === cursor ? '<span class="t">' : "$unused",
        '<span class="t" data-started="' + Date.parse(sheet.startedAt) + '">'));
  return '<h1 class="sheet">' + title(sheet.name, sheet.target) + '</h1>' +
    '<p class="note">This takes about a minute. The page updates as each step finishes.</p>' +
    heading("Timeline") + '<ul class="stages">' + rows.join("") + "</ul>";
}
function recheckLine(pinned: Sheet, result?: Recheck | null) {
  if (!result) return "";
  const { trial, state } = result;
  const hosts = result.behavior?.hosts;
  const changes = ([
    [result.behavior?.refusedHosts, "New refused hosts.", "Hosts refused only in the approved trial."],
    [result.behavior?.plantedFileOpens, "Planted files opened on recheck.", "Planted files opened only in the approved trial."],
    [result.behavior?.filesLeft, "New paths left in the working directory.", "Paths left only in the approved trial."],
  ] as const).flatMap(([delta, added, removed]) => delta ? [
    delta.added.length ? findingLine(added, delta.added.map(quote).join(", ") + ".", "differs") : "",
    delta.removed.length ? findingLine(removed, delta.removed.map(quote).join(", ") + ".", "differs") : "",
  ].filter(Boolean) : []);
  const behavior = result.behavior ? '<p class="how">Hosts: ' + (hosts ?
    (hosts.added.length ? "New hosts: " + hosts.added.map(quote).join(", ") + ". " : "") +
    (hosts.removed.length ? "Hosts absent this time: " + hosts.removed.map(quote).join(", ") + "." : "") +
    (!hosts.added.length && !hosts.removed.length ? "The same hosts were contacted." : "")
    : "A host comparison was unavailable.") + '</p>' +
    (result.behavior.probes.length ? '<p class="how">Probes: ' + result.behavior.probes.map(probe => quote(probe.tool) + " " +
      escape(probe.before) + " before and " + escape(probe.after) + " on recheck.").join(" ") + '</p>' : "") +
    findingsList(changes) : "";
  if (state === "unavailable" || !trial.surface) {
    return '<p class="how"><span class="differs">Recheck did not finish.</span> ' +
      escape(trial.failure ? failureSentence(trial.failure, trial.untrustedData?.diagnostic) : "The server did not return a tool surface.") + "</p>" + behavior;
  }
  const timing = "Rechecked on " + utc(trial.finishedAt) + " in " + seconds(trial.timeline.elapsedMs) + ".";
  const updated = trial.surface.untrustedData.tools;
  if (state === "matches") {
    return '<p class="how"><span class="agrees">Still matches.</span> ' + timing +
      " The sandbox offered the same " + updated.length + (updated.length === 1 ? " tool" : " tools") + " as the pinned surface.</p>" + behavior;
  }
  return '<p class="how"><span class="differs">Changed since approval.</span> ' + timing +
    changeText(result.approvedTools ?? pinned.surface?.untrustedData.tools ?? [],updated) + "</p>" + behavior;
}

function canApproveSheet(sheet: Sheet) {
  return !!sheet.surface && !sheet.failure && sheet.cleanup === "destroyed";
}

function decision(sheet: Extract<DisplaySheet,{state:"finished"}>, view: ReviewDisplay) {
  if (!sheet.surface) return '<p class="s">' + noDecisionMessage + '</p>';
  const value: Decision | null = sheet.decision;
  if (value) {
    return '<p class="decided">' + (value.decision === "approve" ? "Approved" : "Rejected") +
      " through the review page on " + utc(value.at) + "." + (value.hash ? " Pinned surface " + hashShort(value.hash) + "." : "") +
      "</p>" + (view.canReview && view.hold ? holdForm(sheet.id,view.hold.hash) : "") +
      (value.note ? '<p class="note">' + escape(value.note) + "</p>" : "") +
      recheckLine(sheet, view.recheck) +
      (view.canReview && value.decision === "approve" ? '<form data-recheck method="post" action="/api/trials/' + attr(sheet.id) +
        '/recheck?stream=1"><button class="plain" type="submit">Recheck now</button></form>' : "");
  }
  if (view.recorded) return '<p class="s">This is a recorded run' + (view.agentStarted ? ' started by an agent over MCP' : '') +
    '. Start a trial from <a href="/">the home page</a> to decide one yourself.</p>';
  if (!view.canReview) return '<p class="s">' + (sheet.workspaceId ?
    'The person decides in their <a href="/inbox">Probation inbox</a>.' : 'The person who started this trial decides it.') + '</p>';
  return '<form class="decision" method="post" action="/api/trials/' + attr(sheet.id) + '/decision"><textarea name="note" aria-label="Note for the record" placeholder="Note for the record"></textarea><div class="actions">' +
    (canApproveSheet(sheet) ?
     '<button class="primary" type="submit" name="decision" value="approve">Approve for this need</button>' : "") +
    '<button class="plain" type="submit" name="decision" value="reject">Reject</button></div></form>';
}
function hostReview(sheet: Sheet, view: ReviewDisplay) {
  const hosts = view.canReview && !view.recorded ? hostsForReview(sheet) : [];
  if (!hosts.length) return "";
  const single = hosts.length === 1;
  return '<form class="decision" method="post" action="/t/' + attr(sheet.id) + '/allow-hosts">' +
    '<p class="s">This server tried to reach ' + hosts.map(quote).join(", ") +
    (single ? ". Allowing that host lets the server send anything it holds in the sandbox there."
      : ". Allowing those hosts lets the server send anything it holds in the sandbox to them.") +
    ' The trial runs again with the same probe calls.</p><div class="actions"><button class="primary" type="submit">' +
    (single ? "Allow this host and run again" : "Allow these hosts and run again") + '</button></div></form>';
}
function reviewControls(id: string, view: ReviewDisplay) {
  if (!view.canReview) return "";
  const control = (action: string, label: string, copy = "") =>
    '<form class="decision" method="post" action="/t/' + attr(id) + '/' + action + '">' + copy +
    '<button class="plain" type="submit">' + label + '</button></form>';
  return (view.canReopen ? control("reopen-trials", "Allow trials of this server again") : "") +
    (view.grantedHosts?.length ? control("revoke-hosts", "Stop allowing these hosts",
      '<p class="how">Hosts allowed by the person: ' + view.grantedHosts.map(quote).join(", ") + '.</p>') : "");
}
export async function renderTrialStart(offer: Offer, token: string, calls: TrialInput["calls"], github?: string) {
  const pending = { id: "", state: "running" as const, name: offer.name, candidateId: offer.candidateId,
    target: offer.target, need: offer.need, calls, startedAt: new Date().toISOString(), stages: [] };
  return template("sheet", { github: gitHub(github), content: '<section id="browser-trial" data-offer="' +
    escape(token) + '">' + running(pending) + "</section>" });
}

export function capFragment(back: string, limit?: SandboxLimit) {
  const heading = limit?.reason === "hourly" ? "Hourly sandbox limit reached" :
    limit ? "All sandbox slots are in use" : "Trial limit reached";
  const retry = limit?.reason === "hourly"
    ? "Try again after " + utc(new Date(Math.ceil(limit.retryAt / 60000) * 60000).toISOString()) + "."
    : limit ? "Try again when a sandbox finishes." : "";
  return '<h1 class="sheet">' + heading + '</h1>' + (retry ? '<p class="how">' + retry + '</p>' : '') + '<p class="how"><a href="' +
    escape(back) + '">' + (back === "/inbox" ? "Back to the inbox" : "Back to the sheet") + '</a></p>';
}
export function renderSandboxLimit(back: string, limit: SandboxLimit, github?: string) {
  return template("sheet", { content: capFragment(back,limit), github: gitHub(github) });
}
export async function renderSheet(sheet: DisplaySheet, github?: string, view: ReviewDisplay = {}) {
  return template("sheet", { github: gitHub(github), content: sheetFragment(sheet, view) });
}
const fieldLabels = {description:"description",inputSchema:"input schema",outputSchema:"output schema",title:"title",annotations:"annotations"};
function findingLine(label: string, fact: string, style: string) {
  return "<li>" + (style ? '<span class="' + style + '">' + label + "</span>" : label) +
    (fact ? " " + fact : "") + "</li>";
}
const findingsList = (findings: string[]) => findings.length ? '<ul class="findings">' + findings.join("") + "</ul>" : "";
function sheetFindings(sheet: Sheet, currentGrant?: string[], hold?: Hold) {
  const indexed = sheet.index.observation?.untrustedData.tools ?? [];
  const actual = sheet.surface?.untrustedData.tools ?? [];
  const findings: string[] = [];
  const diff = sheet.difference;
  const finding = (label: string, fact = "", style = "agrees") =>
    findings.push(findingLine(label, fact, style));
  if (hold) {
    finding("Held.", "The tool list changed after approval:" + changeText(hold.before,hold.after) +
      " Calls are refused until you approve the new list or stop using the server.", "differs");
  }
  for (const call of sheet.calls.items) {
    if (probeSucceeded(call.status) && call.status.endsWith("_output_omitted") && call.summary) {
      finding("The probe call succeeded.", quote(call.tool) + " returned " + Math.round(call.summary.bytes / 1000) +
        " kB; the stored preview is shortened.");
    }
  }
  const failed = failedProbe(sheet);
  if (failed) finding("The probe call failed.", quote(failed.tool) + " returned " + quote(failed.status) + ".", "differs");
  if (diff) {
    if (!diff.indexedOnly.length && !diff.trialOnly.length && diff.changed.length) {
      const fields = [...new Set(diff.changed.flatMap(tool => tool.fields))];
      const summary = fields.every(field => field === "description" || field === "inputSchema")
        ? "a different description or input schema" : "differences in " + andList(fields.map(field => fieldLabels[field]));
      finding("Differs from the index.", "Both list " + indexed.length + (indexed.length === 1 ? " tool under the same name; " : " tools under the same names; ") +
        diff.changed.length + (diff.changed.length === 1 ? " has " : " have ") + escape(summary) + ".", "differs");
    } else if (diff.indexedOnly.length || diff.trialOnly.length) {
      finding("Differs from the index.", "The index observed " + indexed.length + " tools. The sandbox offered " + actual.length + ".", "differs");
    } else finding("Agrees with the index.", "Both observations list " + indexed.length + (indexed.length === 1 ? " tool." : " tools."));
  }
  const fetch = sheet.calls.items.find(item => item.tool === "fetch_url" && probeSucceeded(item.status));
  const missing = sheet.calls.items.map(item => ({ tool: item.tool, host: pageHost(item.arguments?.url) }))
    .find(call => call.host && !sheet.network.items?.some(hit => hit.host === call.host));
  const additionalHosts = extraContactedHosts(sheet);
  if (missing && additionalHosts.length) {
    const { tool, host: askedHost } = missing;
    const action = tool === "fetch_url" ? "fetch " + quote(askedHost) : "run " + quote(tool) + " for " + quote(askedHost);
    finding("Contacted a host beyond the page asked for.", "The call to " + action + " went to " +
      additionalHosts.map(quote).join(", ") + ". The sandbox never contacted " + quote(askedHost) + ".", "differs");
  } else if (additionalHosts.length) {
    finding("Contacted hosts beyond the registry.", additionalHosts.map(quote).join(", ") + ".", "differs");
  }
  if (fetch && !fetch.status.endsWith("_output_omitted")) finding("The probe call succeeded.", quote(fetch.tool) + " returned the page in " + seconds(fetch.ms) + ".");
  if (failed && sheet.network.refused?.items.length) finding("A probe call failed after a refused connection.", "", "differs");
  if (hostGrantChangedSurface(sheet)) finding("The tool list changed once the host was allowed, so the earlier probe call was not sent.", "", "differs");
  const refused = sheet.network.refused;
  const refusedHosts = [...new Set(refused?.items.map(event => event.host))];
  if (refusedHosts.length) {
    finding("Tried to reach hosts outside the allowlist.", refusedHosts.map(quote).join(", ") + ".", "differs");
  } else if (refused) {
    finding("No refused connection attempts.");
  }
  if (sheet.reviewerHosts?.length && (sheet.reviewerHosts.length !== currentGrant?.length ||
      sheet.reviewerHosts.some(host => !currentGrant.includes(host)))) {
    finding("Hosts allowed by the person:", sheet.reviewerHosts.map(quote).join(", ") + ".", "");
  }
  const planted = sheet.files.planted;
  const opened = planted?.items.filter(file => file.opened).map(file => file.path) ?? [];
  if (opened.length) finding("Opened a planted credential file.", opened.map(quote).join(", ") + ".", "differs");
  else if (planted?.complete) finding("Did not open the planted credential files.");
  if (planted && !planted.complete) finding("The planted file watch was incomplete.", "", "");
  if (refused === null && sheet.target?.kind === "remote") {
    finding("Remote endpoint: no process ran in the sandbox, so file reads and refused connections do not apply.", "", "");
  }
  if (sheet.files.added?.length === 0) finding("No files left in the working directory.");
  return {findings, fetch};
}

export function sheetFragment(sheet: DisplaySheet, view: ReviewDisplay = {}) {
  if (sheet.state === "running") return running(sheet);
  const observed = sheet.index.observation;
  const indexed = observed?.untrustedData.tools ?? [];
  const actual = sheet.surface?.untrustedData.tools ?? [];
  const tools = [...new Set([...actual, ...indexed].map(tool => tool.name))];
  const { findings, fetch } = sheetFindings(sheet, view.grantedHosts, view.hold);
  const changed = new Map(sheet.difference?.changed.map(tool => [tool.name,tool.fields]));
  const refused = sheet.network.refused;
  const refusedByHost = new Map<string, { stages: Set<string>; count: number }>();
  for (const event of refused?.items ?? []) {
    const row = refusedByHost.get(event.host) ?? { stages: new Set<string>(), count: 0 };
    row.stages.add(event.stage);
    row.count++;
    refusedByHost.set(event.host, row);
  }
  const estimate = sheet.providerFacts?.estimatedMicroUsd;
  const cost = sheet.provider === "Sandcovery" && typeof estimate === "number" && Number.isFinite(estimate) && estimate >= 0
    ? ' · <a href="https://www.sandcovery.com/docs/billing#what-you-pay">Rate-card estimate $' + (estimate / 1_000_000).toFixed(6) + '</a>' : "";
  const receiptPath = signedReceiptPath(sheet);
  const head = '<h1 class="sheet">' + title(sheetName(sheet), sheet.target) + '</h1>' +
    '<p class="facts">trial ' + escape(sheet.id) + " · " + utc(sheet.startedAt) + " · " + escape(sheet.provider) +
    " sandbox" + (sheet.providerFacts?.vcpu && sheet.providerFacts?.memoryMib
      ? ", " + sheet.providerFacts.vcpu + " vCPU " + (sheet.providerFacts.memoryMib / 1024) + " GiB" : "") +
    " · " + seconds(sheet.timeline.sandboxMs) + (sheet.cleanup === "destroyed" ? " · sandbox destroyed" : "") + cost + '</p>' +
    '<p class="facts">' + (sheet.need ? "need: " + escape(sheet.need) + " · " : "") +
    '<a href="' + escape(recordLink(sheet.candidate.untrustedData.handle, sheet.candidateId)) + '">Wellknown record</a> · ' +
    '<a href="/t/' + attr(sheet.id) + '.json">this sheet as JSON</a>' +
    (receiptPath ? ' · <a href="' + receiptPath + '">signed receipt</a>' : "") + '</p>';
  const toolsTable = table(["Tool", "In the index", "In the sandbox"], tools.map(tool => {
    const listed = indexed.some(item => item.name === tool);
    const found = actual.some(item => item.name === tool);
    const fields = changed.get(tool);
    const sandbox = fields?.length ? 'Yes, changed<span class="sub">' + escape(andList(fields.map(field => fieldLabels[field]))) + '</span>' :
      sheet.surface ? found ? "Yes" : "Missing" : "";
    return "<tr>" + cell("Tool", escape(tool), "mono") + cell("In the index", observed ? listed ? "Yes" : "Missing" : "") +
      cell("In the sandbox", sandbox, fields?.length || (sheet.surface && !found) ? "differs" : undefined) + "</tr>";
  }).join(""));
  const calls = table(["Call", "Result", "Time"], sheet.calls.items.map(call => {
    const data = call.untrustedData as { structuredContent?: { text?: string }; content?: { text?: string }[] } | undefined;
    const text = data?.structuredContent?.text ?? data?.content?.[0]?.text ?? (data ? JSON.stringify(data) : undefined);
    const label = probeSucceeded(call.status) ? text ? "Returned text" : "Succeeded" : escape(call.status);
    const preview = text ? '<pre class="quoted">' + escape(text) + "</pre>" : resultPreview(call.summary);
    return "<tr>" + cell("Call", escape(call.tool + (call.arguments ? " " + JSON.stringify(call.arguments) : "")), "mono") +
      cell("Result", label + preview) + cell("Time", seconds(call.ms), "num") + "</tr>";
  }).join(""), "Time", "calls");
  const during = (stages: Iterable<string>) => andList([...new Set([...stages].map(stage => stage.startsWith("call_")
    ? sheet.calls.items[Number(stage.slice(5))]?.tool ?? "Probe call"
    : stageNames[stage] ?? stage))].map(escape));
  const hosts = table(["Host", "During", "Connections"], (sheet.network.items ?? []).map(hit =>
    "<tr>" + cell("Host", escape(hit.host), "mono" + (hit.host === "gateway.pipeworx.io" && fetch ? " differs" : "")) +
    cell("During", during(hit.stages ?? [])) + cell("Connections", String(hit.count), "num") + "</tr>").join(""), "Connections");
  const refusedTable = refused && refusedByHost.size
    ? heading("Hosts refused", refused.method + (refused.truncated ? " The log reached its limit." : "")) +
      table(["Host", "During", "Attempts"], [...refusedByHost].map(([host, hit]) => "<tr>" +
        cell("Host", escape(host), "mono") + cell("During", during(hit.stages)) +
        cell("Attempts", String(hit.count), "num") + "</tr>").join(""), "Attempts")
    : "";
  const files = sheet.files.added === null ? "" : sheet.files.added.length
    ? '<pre class="quoted">' + escape(sheet.files.added.join("\n")) + "</pre>" : "<p>None.</p>";
  const timeline = [];
  if (sheet.timeline.readyMs !== undefined) timeline.push(stageRow("Sandbox ready", sheet.timeline.readyMs));
  const timings = sheet.timeline.measurementsMs;
  if (sheet.target?.kind === "remote") {
    const runtime = sheet.timeline.stages.find(stage => stage.name === "runtime_ready")?.ms;
    const endpoint = sheet.timeline.stages.find(stage => stage.name === "endpoint_reached")?.ms;
    if (runtime !== undefined) timeline.push(stageRow("Guest runtime ready", runtime));
    if (endpoint !== undefined) timeline.push(stageRow("Endpoint reached", endpoint));
  }
  const oldCommandStart = sheet.providerFacts?.execMs === undefined ? undefined :
    sheet.timeline.sandboxMs - sheet.providerFacts.execMs - (sheet.providerFacts.destroyMs ?? 0);
  let end = oldCommandStart ?? sheet.timeline.readyMs ?? 0;
  for (const [key, stage, label] of [
    ["runtimeBootstrap", "runtime_bootstrap", "Guest runtime ready"], ["install", "install", "Package installed"],
    ["installAndInitialize", "initialize", "Package installed and server answered initialize"],
    ["initialize", "initialize", "Server answered initialize"], ["toolsList", "tools_list", "tools/list answered"],
  ]) {
    if (typeof timings[key] !== "number") continue;
    end = Math.min(sheet.timeline.elapsedMs, Math.max(end, sheet.timeline.stages.find(item => item.name === stage)?.ms ?? end) + timings[key]);
    timeline.push(stageRow(label, end));
  }
  for (const [index, item] of sheet.calls.items.entries()) {
    end = Math.min(sheet.timeline.elapsedMs, Math.max(end, sheet.timeline.stages.find(stage => (stage.name === "call_" + index || (index === 0 && stage.name === "probe")))?.ms ?? end) + item.ms);
    timeline.push(stageRow(item.tool + (probeSucceeded(item.status) ? " returned" : " finished"), end));
  }
  if (sheet.failure) timeline.push(stageRow(failureSentence(sheet.failure, sheet.untrustedData?.diagnostic),
    Math.max(end, sheet.timeline.stages.find(stage => stage.name === sheet.failure?.stage)?.ms ?? 0), "failed"));
  if (sheet.cleanup === "destroyed") timeline.push(stageRow("Sandbox destroyed", sheet.timeline.stages.findLast(stage => stage.name === "destroyed")?.ms ?? sheet.timeline.sandboxMs));
  const receipt = "hash" in sheet.receipt && sheet.receipt.hash ? '<p class="mono">sha256 ' + hashShort(sheet.receipt.hash) + " · " +
    (sheet.receipt.state === "verified" ? "signature verified by Wellknown" : sheet.receipt.state === "verification_timeout"
      ? "Signed. Wellknown did not answer the verification request within 30 s." : "signature not verified by Wellknown") +
    " · " + (sheet.receipt.stored ? "stored" : "not stored") + "</p>" : "";
  const needsProbe = sheet.workspaceId && !sheet.decision && !view.recorded && !canApproveSheet(sheet) &&
    !sheet.calls.items.some(call => probeSucceeded(call.status));
  const verify = receiptPath && (view.recorded || !sheet.workspaceId) ?
    '<p class="how">Verify this receipt at Wellknown.</p><pre class="connect">' +
    escape("curl -fsS " + new URL(receiptPath,sheet.publicUrl).href +
      " | curl -fsS -H 'Content-Type: application/json' --data-binary @- https://wellknown.network/api/v1/receipts/verify") + '</pre>' : "";
  const content = head + verify + findingsList(findings) +
    '<h2 id="decision">Decision</h2>' + (sheet.surface ? '<p class="how">' + (needsProbe
      ? "Approval needs a trial with a probe call. Ask your agent to run the trial again."
      : "Approving pins this tool surface. A later recheck reports any change to it.") + '</p>' : "") +
    decision(sheet, view) + hostReview(sheet, view) + reviewControls(sheet.id, view) +
    (view.use ? useTable(sheet.id, view.use, view.callTools) : "") +
    heading("Tools", "Index column: Wellknown’s " + (sheet.index.reference ? "saved observation" : "observation") +
      (observed?.lastSeenAt ? " on " + utc(observed.lastSeenAt) : "") +
      ". Sandbox column: tools/list answered inside this trial.") + toolsTable +
    heading("Calls", "Probe calls chosen by the caller. Results are third-party text.") + calls +
    heading("Hosts contacted", sheet.network.method) + hosts + refusedTable +
    heading("Files", "Files present in the working directory after the run and absent before it. Package caches are excluded. Reads and files removed during the run are outside this view.") + files +
    heading("Timeline") + '<ul class="stages">' + timeline.join("") + "</ul>" +
    (receipt ? heading("Receipt", "A signed record of this trial in the Wellknown receipt format.") + receipt : "");
  return content;
}
