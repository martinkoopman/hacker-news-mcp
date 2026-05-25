#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const HN_API = "https://hacker-news.firebaseio.com/v0";
const ALGOLIA_API = "https://hn.algolia.com/api/v1";

interface HNItem {
  id: number;
  type?: string;
  by?: string;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  text?: string;
  time?: number;
  kids?: number[];
  deleted?: boolean;
  dead?: boolean;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return (await res.json()) as T;
}

async function getTopStories(limit: number) {
  const ids = await fetchJson<number[]>(`${HN_API}/topstories.json`);
  const slice = ids.slice(0, limit);
  const items = await Promise.all(
    slice.map((id) => fetchJson<HNItem>(`${HN_API}/item/${id}.json`)),
  );
  return items.map((item) => ({
    id: item.id,
    title: item.title ?? "(no title)",
    url: item.url ?? `https://news.ycombinator.com/item?id=${item.id}`,
    score: item.score ?? 0,
    by: item.by ?? "(unknown)",
    descendants: item.descendants ?? 0,
  }));
}

interface AlgoliaHit {
  objectID: string;
  title?: string;
  url?: string;
  points?: number;
  author?: string;
  created_at?: string;
}

async function searchHn(query: string, limit: number) {
  const url = `${ALGOLIA_API}/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=${limit}`;
  const data = await fetchJson<{ hits: AlgoliaHit[] }>(url);
  return data.hits.map((h) => ({
    id: Number(h.objectID),
    title: h.title ?? "(no title)",
    url: h.url ?? `https://news.ycombinator.com/item?id=${h.objectID}`,
    score: h.points ?? 0,
    author: h.author ?? "(unknown)",
    created_at: h.created_at ?? null,
  }));
}

async function getStory(id: number) {
  const story = await fetchJson<HNItem | null>(`${HN_API}/item/${id}.json`);
  if (!story || story.deleted || story.dead) {
    throw new Error(`Story ${id} not found, deleted, or dead`);
  }

  const kidIds = story.kids ?? [];
  const comments = await Promise.all(
    kidIds.map((cid) => fetchJson<HNItem | null>(`${HN_API}/item/${cid}.json`)),
  );

  return {
    id: story.id,
    title: story.title ?? "(no title)",
    url: story.url ?? `https://news.ycombinator.com/item?id=${story.id}`,
    score: story.score ?? 0,
    by: story.by ?? "(unknown)",
    descendants: story.descendants ?? 0,
    comments: comments
      .filter((c): c is HNItem => !!c && !c.deleted && !c.dead)
      .map((c) => ({
        id: c.id,
        by: c.by ?? "(unknown)",
        text: c.text ?? "",
        time: c.time ?? 0,
      })),
  };
}

const TOOLS = [
  {
    name: "get_top_stories",
    description:
      "Returns the current top stories from the Hacker News front page (news.ycombinator.com). Use this when the user asks what's trending, popular, or on HN right now. Returns up to `limit` stories with id, title, url, score, author, and comment count. Default limit 10, maximum 30.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Number of stories to return (1-30). Defaults to 10.",
          minimum: 1,
          maximum: 30,
        },
      },
    },
  },
  {
    name: "get_story",
    description:
      "Fetches a single Hacker News story by its numeric ID, including its top-level comments. Use when the user wants details about a specific HN post, wants to read the discussion thread, or references a story ID returned by a previous tool call (e.g. from get_top_stories). Returns the story (id, title, url, score, author, comment count) plus an array of top-level comments only — replies are not included. Comment text contains HTML entities and tags (<p>, <a>, etc.) as returned by the HN API.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "number",
          description: "The numeric Hacker News story ID (e.g. 48258015).",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "search_hn",
    description:
      "Searches the Hacker News archive for past stories matching a text query, using HN's Algolia search index. Use when the user asks about historical coverage on HN — past discussions, older posts, or questions like 'has HN talked about X' or 'what did HN say about Y last year'. Do NOT use this tool for 'what's popular right now' or 'top stories' — for that, use get_top_stories instead. Returns matching stories (id, title, url, score, author, ISO created_at timestamp) sorted by Algolia's relevance ranking. Default limit 10, maximum 30.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Free-text search query (e.g. 'rust async runtime' or 'antitrust google').",
        },
        limit: {
          type: "number",
          description: "Number of results to return (1-30). Defaults to 10.",
          minimum: 1,
          maximum: 30,
        },
      },
      required: ["query"],
    },
  },
];

const server = new Server(
  { name: "hacker-news", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    if (name === "get_top_stories") {
      const rawLimit = (args?.limit as number | undefined) ?? 10;
      const limit = Math.max(1, Math.min(30, Math.floor(rawLimit)));
      const stories = await getTopStories(limit);
      return {
        content: [{ type: "text", text: JSON.stringify(stories, null, 2) }],
      };
    }
    if (name === "get_story") {
      const id = args?.id as number | undefined;
      if (typeof id !== "number" || !Number.isFinite(id)) {
        throw new Error("`id` must be a number");
      }
      const story = await getStory(id);
      return {
        content: [{ type: "text", text: JSON.stringify(story, null, 2) }],
      };
    }
    if (name === "search_hn") {
      const query = args?.query as string | undefined;
      if (typeof query !== "string" || query.trim().length === 0) {
        throw new Error("`query` must be a non-empty string");
      }
      const rawLimit = (args?.limit as number | undefined) ?? 10;
      const limit = Math.max(1, Math.min(30, Math.floor(rawLimit)));
      const results = await searchHn(query, limit);
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
      };
    }
    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Logs must go to stderr — stdout is reserved for the MCP JSON-RPC stream.
  console.error("hacker-news MCP server running on stdio");
}

main().catch((err) => {
  console.error("Server failed to start:", err);
  process.exit(1);
});
