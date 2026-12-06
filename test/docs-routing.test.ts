import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { mcpHostnames } from "../src/mcp";
import { handleGuide } from "../src/site";
import { callTool, createClick, initialize } from "./helpers";

const ORIGIN = "https://clickmcp.com";

describe("/docs routing", () => {
  it("serves the human guide at /docs and its pages", async () => {
    for (const path of ["/docs", "/docs/create-a-click", "/docs/claude-code"]) {
      const response = await SELF.fetch(`${ORIGIN}${path}`, { headers: { accept: "text/html" } });
      expect(response.headers.get("x-test-guide"), path).toBe("1");
      expect(await response.text(), path).toContain(`guide ${path}`);
    }
  });

  it("keeps the agent docs at /docs/agents, /docs.md and markdown /docs", async () => {
    const html = await SELF.fetch(`${ORIGIN}/docs/agents`, { headers: { accept: "text/html" } });
    expect(html.headers.get("x-test-guide")).toBeNull();
    const body = await html.text();
    expect(body).toContain('<h2 id="quickstart">');
    expect(body).toContain('<link rel="canonical" href="https://clickmcp.com/docs/agents">');
    const md = await SELF.fetch(`${ORIGIN}/docs.md`);
    expect(md.headers.get("content-type")).toContain("text/markdown");
    expect(await md.text()).toContain("## Quickstart");
    const negotiated = await SELF.fetch(`${ORIGIN}/docs`, { headers: { accept: "text/markdown" } });
    expect(negotiated.headers.get("x-test-guide")).toBeNull();
    expect(await negotiated.text()).toContain("## Quickstart");
  });

  it("falls back to the agent docs when the GUIDE binding is absent", async () => {
    const request = new Request("https://clickmcp.com/docs", { headers: { accept: "text/html" } });
    expect(await handleGuide(request, {} as Env)).toBeNull();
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
