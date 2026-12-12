import assert from "node:assert/strict";
import test from "node:test";
import { normalize, sha } from "../src/model.ts";
import { publicAddress, remoteGateway } from "../src/remote-gateway.ts";

const endpoint = "https://mcp.example.com/peer";
const address = {address:"93.184.215.14",family:4};
const tool = {name:"read"};
const call = {tool:"read",arguments:{}};
const pin = sha(normalize([tool]));
const body = async function* (text: string) { yield Buffer.from(text); };

test("remote gateway rejects special-use addresses, including mixed DNS answers",async () => {
  for (const ip of ["127.0.0.1","10.1.1.1","172.16.0.1","192.168.1.1","169.254.169.254","100.100.100.200",
    "168.63.129.16","198.18.0.1","224.0.0.1","::","::1","::ffff:127.0.0.1","::ffff:93.184.215.14","fd00:ec2::254",
    "fe80::1","64:ff9b::a00:1","2002:a00:1::1","2001:db8::1"]) assert.equal(publicAddress(ip),false,ip);
  assert.equal(publicAddress(address.address),true);
  assert.equal(publicAddress("2606:4700::1111"),true);
  const verify = remoteGateway({
    resolve:async()=>[address,{address:"169.254.169.254",family:4}],
    exchange:async()=>assert.fail("A mixed answer must never connect."),
  });
  assert.equal((await verify(endpoint,pin,call)).failure?.code,"address_refused");
  for (const target of ["http://mcp.example.com","https://127.0.0.1","https://mcp.example.com:444/"])
    assert.equal((await verify(target,pin,call)).failure?.code,"address_refused");
});

test("remote gateway refuses cross-host redirects and checks DNS again on same-host redirects",async () => {
  for (const location of ["https://other.example.com/peer","https://mcp.example.com/changed","http://mcp.example.com/peer"]) {
    let queries=0, requests=0;
    const verify=remoteGateway({
      resolve:async()=>++queries===1?[address]:[{address:"127.0.0.1",family:4}],
      exchange:async()=>{requests++;return {status:307,location,body:body("")};},
    });
    const result=await verify(endpoint,pin,call);
    assert.equal(result.failure?.code,location.includes("other")?"redirect_refused":"address_refused");
    assert.equal(requests,1);
    assert.equal(queries,location.endsWith("changed")?2:1);
  }
});

test("remote gateway follows a safe negotiation redirect, keeps the MCP session, and stops on mismatch",async () => {
  const methods:string[]=[];
  let redirected=false, changed=false;
  const verify=remoteGateway({
    resolve:async()=>[address],
    exchange:async(url,pinned,raw,headers)=>{
      assert.deepEqual(pinned,address);
      if (!redirected) {
        redirected=true;
        return {status:308,location:"/new",body:body("")};
      }
      const {id,method}=JSON.parse(raw);
      methods.push(method);
      if (method!=="initialize") assert.equal(headers["Mcp-Session-Id"],"fixture");
      if (id===undefined) return {status:202,body:body("")};
      const result=method==="initialize"?{protocolVersion:"2025-03-26"}:
        method==="tools/list"?{tools:changed?[tool,{name:"new"}]:[tool]}:{content:[{type:"text",text:"ok"}]};
      const reply=JSON.stringify({jsonrpc:"2.0",id,result});
      return {status:200,session:"fixture",type:"text/event-stream",body:body("data: "+reply+"\n\n")};
    },
  });
  assert.equal((await verify(endpoint,pin,call)).calls[0]?.status,"ok");
  assert.deepEqual(methods,["initialize","notifications/initialized","tools/list","tools/call"]);
  changed=true;
  methods.length=0;
  const refused=await verify(endpoint,pin,call);
  assert.equal(refused.tools?.length,2);
  assert.equal(refused.calls.length,0);
  assert.deepEqual(methods,["initialize","notifications/initialized","tools/list"]);
});

test("remote gateway caps the reply and includes DNS in the deadline",async () => {
  const oversize=remoteGateway({resolve:async()=>[address],exchange:async()=>({status:200,body:body("x".repeat(512*1024+1))})});
  assert.equal((await oversize(endpoint,pin,call)).failure?.code,"response_limit");
  const slow=remoteGateway({deadline:20,resolve:()=>new Promise(resolve=>setTimeout(()=>resolve([address]),100)),
    exchange:async()=>assert.fail("A timed-out lookup must not connect.")});
  assert.equal((await slow(endpoint,pin,call)).failure?.code,"deadline");
});
