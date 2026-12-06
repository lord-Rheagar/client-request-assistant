import { type Http, ServiceError, request } from "./http.ts";
import type { Block, NotionPort } from "./types.ts";

const VERSION = "2022-06-28";
const NOTION_TYPES = { h2: "heading_2", p: "paragraph", bullet: "bulleted_list_item", todo: "to_do" } as const;
const FROM_NOTION: Record<string, Block["type"]> = Object.fromEntries(Object.entries(NOTION_TYPES).map(([k, v]) => [v, k as Block["type"]]));

const richText = (text: string) => [{ type: "text", text: { content: text } }];
const plain = (rt: any[] | undefined) => (rt ?? []).map((t) => t.plain_text ?? t.text?.content ?? "").join("");

function toNotion(b: Block) {
  const type = NOTION_TYPES[b.type];
  const content: Record<string, unknown> = { rich_text: richText(b.text) };
  if (b.type === "todo") content.checked = Boolean(b.checked);
  return { object: "block", type, [type]: content };
}

function fromNotion(n: any): Block {
  const type = FROM_NOTION[n.type];
  if (!type) return { type: "p", text: `[unsupported block: ${n.type}]` };
  const body = n[n.type];
  return type === "todo" ? { type, text: plain(body.rich_text), checked: Boolean(body.checked) } : { type, text: plain(body.rich_text) };
}

export function notionPort(h: Http, token: string): NotionPort {
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": VERSION, "Content-Type": "application/json" };
  const id = (raw: string) => raw.replace(/-/g, "");

  async function api(method: string, path: string, body?: unknown): Promise<any> {
    const r = await request(h, `https://api.notion.com/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status >= 200 && r.status < 300) return r.body;
    if (r.status === 404) {
      throw new ServiceError("Notion", `Not found: ${path}. Open the page in Notion > ... > Connections and add your integration.`);
    }
    throw new ServiceError("Notion", `${method} ${path} failed: ${r.body?.message ?? `HTTP ${r.status}`}`);
  }

  async function children(parent: string): Promise<any[]> {
    const out: any[] = [];
    let cursor = "";
    do {
      const body = await api("GET", `/blocks/${id(parent)}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
      out.push(...body.results);
      cursor = body.has_more ? body.next_cursor : "";
    } while (cursor);
    return out;
  }

  /** Notion accepts at most 100 blocks per request. */
  async function append(parent: string, blocks: Block[]): Promise<void> {
    for (let i = 0; i < blocks.length; i += 100) {
      await api("PATCH", `/blocks/${id(parent)}/children`, { children: blocks.slice(i, i + 100).map(toNotion) });
    }
  }

  return {
    async pageTitle(pageId) {
      const p = await api("GET", `/pages/${id(pageId)}`);
      const titleProp = Object.values<any>(p.properties ?? {}).find((v) => v?.type === "title");
      return plain(titleProp?.title);
    },

    async childPages(parentId) {
      return (await children(parentId)).filter((b) => b.type === "child_page" && !b.archived).map((b) => ({ id: b.id, title: b.child_page.title }));
    },

    async createPage(parentId, title, blocks) {
      const page = await api("POST", "/pages", {
        parent: { page_id: id(parentId) },
        properties: { title: { title: richText(title) } },
        children: blocks.slice(0, 100).map(toNotion),
      });
      await append(page.id, blocks.slice(100));
      return page.id;
    },

    async blocks(pageId) {
      return (await children(pageId)).map(fromNotion);
    },

    async replaceBlocks(pageId, blocks) {
      for (const b of await children(pageId)) await api("DELETE", `/blocks/${b.id}`);
      await append(pageId, blocks);
    },
  };
}
