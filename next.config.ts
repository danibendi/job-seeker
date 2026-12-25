import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingRoot: process.cwd(),
  // A shared development preview can hide Next's development badge, which
  // otherwise sits over the tab bar in screenshots.
  ...(process.env.JOB_SEEKER_HIDE_DEV_INDICATOR === "1" ? { devIndicators: false as const } : {}),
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
