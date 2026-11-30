import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingRoot: process.cwd(),
  experimental: {
    cpus: 2,
    serverActions: { bodySizeLimit: "2mb" },
  },
  // Activity tabs that moved to the Operator page (DEV-122). A config redirect
  // answers with a relative Location, so the visitor's host and any #task-
  // anchor are kept.
  async redirects() {
    return [
      { source: "/activity", has: [{ type: "query", key: "tab", value: "tasks" }], destination: "/operator", permanent: false },
      { source: "/activity", has: [{ type: "query", key: "tab", value: "runs" }], destination: "/operator?tab=log", permanent: false },
    ];
  },
};

export default nextConfig;
