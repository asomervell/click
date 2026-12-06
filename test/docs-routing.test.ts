import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { mcpHostnames } from "../src/mcp";
import { handleGuide } from "../src/site";
import { callTool, createClick, initialize } from "./helpers";

const ORIGIN = "https://clickmcp.com";

describe("/docs routing", () => {
  it("serves the human guide at /docs and its pages from the build", async () => {
    for (const [path, title] of [["/docs", "<title>Click Guide</title>"], ["/docs/create-a-click", "<title>Create a Click | Click Guide</title>"], ["/docs/claude-code", "Claude Code"], ["/docs/self-host", "<title>Self-host Click | Click Guide</title>"]] as const) {
      const response = await SELF.fetch(`${ORIGIN}${path}`, { headers: { accept: "text/html" } });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toContain("text/html");
      const body = await response.text();
      expect(body, path).toContain(title);
      expect(body, path).toContain('href="/docs/agents"');
      expect(body, path).not.toContain('<h2 id="mcp-tools">');
    }
  });

  it("keeps the agent docs at /docs/agents, /docs.md and markdown /docs", async () => {
    const html = await SELF.fetch(`${ORIGIN}/docs/agents`, { headers: { accept: "text/html" } });
    const body = await html.text();
    expect(body).toContain('<h2 id="quickstart">');
    expect(body).toContain('<link rel="canonical" href="https://clickmcp.com/docs/agents">');
    const md = await SELF.fetch(`${ORIGIN}/docs.md`);
    expect(md.headers.get("content-type")).toContain("text/markdown");
    expect(await md.text()).toContain("## Quickstart");
    const negotiated = await SELF.fetch(`${ORIGIN}/docs`, { headers: { accept: "text/markdown" } });
    expect(negotiated.headers.get("content-type")).toContain("text/markdown");
    expect(await negotiated.text()).toContain("## Quickstart");
  });

  it("does not publish working notes", async () => {
    const response = await SELF.fetch(`${ORIGIN}/docs/UNVERIFIED`, { headers: { accept: "text/html" } });
    expect(response.status).toBe(404);
  });

  it("falls back to the agent docs when the guide is not in the assets", async () => {
    const request = new Request(`${ORIGIN}/docs`, { headers: { accept: "text/html" } });
    expect(await handleGuide(request, {} as Env)).toBeNull();
    const missing = { ASSETS: { fetch: async () => new Response("nope", { status: 404 }) } } as unknown as Env;
    expect(await handleGuide(request, missing)).toBeNull();
  });

  it("lists both docs pages in the sitemap", async () => {
    const sitemap = await (await SELF.fetch(`${ORIGIN}/sitemap.xml`)).text();
    expect(sitemap).toContain(`${ORIGIN}/docs</loc>`);
    expect(sitemap).toContain(`${ORIGIN}/docs/agents</loc>`);
  });
});

describe("self-hosted hostnames", () => {
  it("accepts the deployment's own hostname with no code change", () => {
    expect(mcpHostnames("click.example.com")).toContain("click.example.com");
    expect(mcpHostnames("click.example.com")).not.toContain("clickmcp.com");
    expect(mcpHostnames("clickmcp.com")).toContain("localhost");
  });

  it("serves MCP tools on a custom domain", async () => {
    const custom = "https://click.example.com";
    const created = await createClick(custom);
    await initialize(custom, created.click_key);
    const me = await callTool(custom, created.click_key, "whoami") as Record<string, unknown>;
    expect(me).toBeTruthy();
  });
});
