import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

let server, browser, origin;
before(async () => {
  server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ channel: process.env.BOOSTED_TEST_BROWSER_CHANNEL || undefined });
});
after(async () => { await browser?.close(); await server?.close(); });

for (const width of [1280, 390]) test(`routes identical resources by host at ${width}px`, async (t) => {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const hosts = ["Laptop", "Workstation"];
  const liveSockets = new Map();
  const offline = new Set();
  let expireLaptop = false;
  let approved = false, stopped = false;
  let completeSend;
  const sendResponse = new Promise((resolve) => { completeSend = resolve; });
  const requests = [], sockets = new Map();
  const profiles = hosts.map((name, i) => ({ id: name, name, baseUrl: i ? "http://127.0.0.1:4799" : origin, createdAt: "2026-01-01" }));
  await page.addInitScript(({ profiles }) => {
    localStorage.setItem("boosted.machines.v1", JSON.stringify({ version: 1, activeId: "Laptop", profiles }));
    for (const p of profiles) localStorage.setItem(`boosted.machine.${p.id}.session`, "session-" + p.id);
  }, { profiles });
  await page.routeWebSocket("**/api/v1/ws", (ws) => {
    const name = new URL(ws.url()).port === "4799" ? "Workstation" : "Laptop";
    if (offline.has(name)) { ws.close(); return; }
    liveSockets.set(name, ws);
    ws.onMessage((message) => { sockets.set(name, JSON.parse(message).token); });
  });
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request(), url = new URL(req.url());
    const host = url.port === "4799" ? "Workstation" : "Laptop";
    const path = url.pathname.slice("/api/v1".length);
    requests.push({ host, path, token: req.headers().authorization });
    const project = { id: "repo", name: "boosted", repoPath: "/repos/boosted", defaultBranch: "main", createdAt: "2026-01-01" };
    const chat = { id: "same", title: "Shared title", projectId: "repo", cwd: project.repoPath, source: "appServer", model: "model", preview: "", status: host === "Workstation" && !stopped ? "active" : "idle", updatedAt: "2026-01-01" };
    if (expireLaptop && host === "Laptop" && path === "/provider-accounts") {
      return route.fulfill({ status: 401, json: { error: "session expired" } });
    }
    let data = [];
    if (path === "/codex/attachments") data = { id: "attached", name: "mesh.png", mimeType: "image/png" };
    if (path.endsWith("/approvals") && host === "Workstation" && !approved) data = [{ id: "approve", method: "item/commandExecution/requestApproval", params: { command: "fixture" } }];
    if (path.endsWith("/approvals/approve")) approved = true;
    if (path.endsWith("/stop")) stopped = true;
    if (path === "/providers") data = [{ id: "codex", label: "Codex", icon: "codex", capabilities: [], settingsFields: [], accountFields: [] }];
    if (path === "/provider-accounts/limits") data = { data: {}, errors: {} };
    if (path === "/codex/chats/same/messages" && req.method() === "POST") {
      await sendResponse;
      data = { threadId: "same", turnId: "turn" };
    }
    if (path === "/setup") data = { needsSetup: false };
    if (path === "/auth/me") data = { username: "operator", role: host === "Laptop" ? "member" : "admin" };
    if (path === "/projects") data = [project];
    if (path === "/codex/chats") data = [chat];
    if (path === "/codex/chats/same") data = { chat, messages: [{ id: "answer", role: "assistant", kind: "message", content: "Reply from " + host }] };
    if (path === "/codex/options") data = { defaultModel: "model", defaultAccessMode: "fullAccess", models: [{ id: "model", model: "model", displayName: "Model", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ id: "low" }], inputModalities: ["text", "image"] }], accessModes: [{ id: "fullAccess", label: "Full access" }] };
    if (path.endsWith("/git/branch")) data = { branch: "main" };
    await route.fulfill({ json: data });
  });

  try {
    await page.goto(origin + "/#chats");
    async function open(host) {
      await page.locator(".chat-list-row").filter({ hasText: "Shared title" }).filter({ hasText: host }).click();
      await page.getByText("Reply from " + host, { exact: true }).waitFor();
      const header = page.locator(".main-surface-header");
      assert.ok(await header.locator(".machine-origin").filter({ hasText: host }).first().isVisible());
    }
    async function back() {
      if (width < 700) await page.getByRole("button", { name: "Back to chats" }).click();
    }
    await page.locator(".chat-list-row").filter({ hasText: "Shared title" }).filter({ hasText: "Workstation" }).waitFor();
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    const checkouts = page.getByRole("dialog", { name: "Choose a checkout" });
    await checkouts.getByRole("button", { name: "boosted Workstation" }).click();
    await page.locator(".new-task-context").getByRole("button", { name: /boosted Workstation/ }).waitFor();
    await back();
    await open("Laptop");
    await page.getByRole("textbox", { name: "Message Codex" }).fill("local draft");
    await back();
    await open("Workstation");
    assert.equal(await page.getByRole("textbox", { name: "Message Codex" }).inputValue(), "");
    await back();
    await open("Laptop");
    assert.equal(await page.getByRole("textbox", { name: "Message Codex" }).inputValue(), "local draft");
    await page.locator('.codex-composer-controls input[type="file"]').setInputFiles({
      name: "mesh.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSVkAAAAASUVORK5CYII=", "base64"),
    });
    await page.getByRole("button", { name: "Remove mesh.png" }).waitFor();
    const send = page.waitForRequest((req) => req.method() === "POST" && req.url().endsWith("/codex/chats/same/messages"));
    await page.getByRole("textbox", { name: "Message Codex" }).press("Enter");
    const request = await send;
    assert.equal(new URL(request.url()).origin, origin);
    assert.deepEqual(request.postDataJSON().attachmentIds, ["attached"]);
    await back();
    await open("Workstation");
    completeSend();
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    const stop = page.waitForRequest((req) => req.url().endsWith("/same/stop"));
    await page.getByTitle("Stop Codex").click();
    assert.equal(new URL((await stop).url()).origin, profiles[1].baseUrl);
    assert.ok(requests.some((req) => req.path.endsWith("/approvals/approve") && req.host === "Workstation"));
    await page.getByText("Reply from Workstation", { exact: true }).waitFor();
    await back();
    offline.add("Laptop");
    liveSockets.get("Laptop").close();
    const laptopChat = page.locator(".chat-list-row").filter({ hasText: "Shared title" }).filter({ hasText: "Laptop" });
    await laptopChat.filter({ hasText: "Offline" }).waitFor();
    assert.ok(await laptopChat.isDisabled());
    offline.clear();
    await page.waitForFunction(() => ![...document.querySelectorAll(".chat-list-row")].find((el) => el.textContent.includes("Shared title") && el.textContent.includes("Laptop"))?.disabled);
    await page.getByRole("button", { name: "All machines", exact: true }).click();
    await page.getByRole("menuitem", { name: "Laptop", exact: true }).click();
    assert.equal(await page.locator(".chat-list-row").filter({ hasText: "Shared title" }).count(), 1);
    await page.getByRole("button", { name: "Laptop", exact: true }).click();
    await page.getByRole("menuitem", { name: "All machines" }).click();
    await page.locator("nav .destination:visible").filter({ hasText: "Projects" }).click();
    const rows = page.locator(".project-page-row");
    assert.equal(await rows.count(), 2);
    await rows.filter({ hasText: "Workstation" }).locator(".project-page-copy").click();
    await page.locator(".project-context").filter({ hasText: "Workstation" }).waitFor();
    await page.evaluate(() => { location.hash = "settings/providers"; });
    const machine = page.getByRole("combobox", { name: "Settings machine" });
    await machine.selectOption("Laptop");
    await page.getByText("An administrator manages provider accounts.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Connect account" }).count(), 0);
    await machine.selectOption("Workstation");
    await page.getByRole("button", { name: "Connect account" }).waitFor();

    // A click from the service worker must resolve the owner even with a colliding thread ID.
    await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
      data: { type: "boosted:notification-click", data: { kind: "codex", id: "same", machineId: "Laptop" } },
    })));
    await page.getByText("Reply from Laptop", { exact: true }).waitFor();
    expireLaptop = true;
    await page.evaluate(() => { location.hash = "settings/providers"; });
    // Reconnect invalidates the authenticated host and rechecks its live catalog.
    await page.route("**/api/v1/auth/me", (route) => new URL(route.request().url()).origin === origin
      ? route.fulfill({ status: 401, json: { error: "session expired" } }) : route.fallback());
    liveSockets.get("Laptop").close();
    await page.waitForFunction(() => !localStorage.getItem("boosted.machine.Laptop.session"));
    assert.equal(await page.evaluate(() => localStorage.getItem("boosted.machine.Workstation.session")), "session-Workstation");
    await page.evaluate(() => { location.hash = "settings/connections"; });
    await page.locator(".settings-machine-row").filter({ hasText: "Workstation" }).getByTitle("Edit machine").click();
    await page.getByRole("textbox", { name: "Machine name" }).fill("Studio");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.evaluate(() => { location.hash = "projects"; });
    await page.locator(".project-page-row").filter({ hasText: "Studio" }).waitFor();
    assert.equal(await page.locator(".project-page-row").filter({ hasText: "Workstation" }).count(), 0);
    assert.deepEqual(Object.fromEntries(sockets), { Laptop: "session-Laptop", Workstation: "session-Workstation" });
    for (const req of requests) {
      if (req.path === "/setup" && !req.token) continue;
      assert.equal(req.token, "Bearer session-" + req.host, req.path);
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(JSON.stringify({ errors, screen: (await page.locator("body").innerText()).slice(0, 1600) }));
    throw error;
  }
});
