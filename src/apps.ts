// The DIY apps Guardian supports. Each user's repo is recognized by the numeric
// ID of the upstream repo it was forked from, which survives upstream renames.

export interface AppConfig {
  key: "trio" | "loop" | "loopfollow" | "loopcaregiver";
  name: string;
  upstreamId: number;
  upstream: string;
  workflowFile: string;
  // The fork's own weekly schedule, in UTC. Guardian checks after it.
  slot: { weekday: number; hour: number; minute: number }; // weekday: 0 = Sunday
  buildJob: string;
  // Other build workflows some forks have used. Builds from them reached
  // TestFlight too, so they count when Guardian looks for the last upload.
  otherBuildWorkflows?: string[];
}

export const APPS: AppConfig[] = [
  {
    key: "trio",
    name: "Trio",
    upstreamId: 766196692,
    upstream: "nightscout/Trio",
    workflowFile: "build_trio.yml",
    slot: { weekday: 0, hour: 6, minute: 43 },
    buildJob: "Build",
  },
  {
    key: "loop",
    name: "Loop",
    upstreamId: 197956863,
    upstream: "LoopKit/LoopWorkspace",
    workflowFile: "build_loop.yml",
    slot: { weekday: 0, hour: 7, minute: 33 },
    buildJob: "Build",
    // LoopWorkspace had a separate "Build Loop Auto" workflow for a while (now "zzz Phasing Out").
    otherBuildWorkflows: ["build_loop_auto.yml"],
  },
  {
    key: "loopfollow",
    name: "LoopFollow",
    upstreamId: 269483437,
    upstream: "loopandlearn/LoopFollow",
    workflowFile: "build_LoopFollow.yml",
    slot: { weekday: 0, hour: 10, minute: 17 },
    buildJob: "Build",
  },
  {
    // Builds from its dev branch: that is the fork's default branch.
    key: "loopcaregiver",
    name: "LoopCaregiver",
    upstreamId: 593427042,
    upstream: "LoopKit/LoopCaregiver",
    workflowFile: "build_loopcaregiver.yml",
    slot: { weekday: 0, hour: 13, minute: 33 },
    buildJob: "Build",
  },
];

export function appByKey(key: string): AppConfig | undefined {
  return APPS.find((a) => a.key === key);
}

// A repo's "source" is the root of its fork network. A fork of a fork still
// points at the original upstream.
export function recognize(repo: { source?: { id: number } | null; parent?: { id: number } | null }): AppConfig | undefined {
  const rootId = repo.source?.id ?? repo.parent?.id;
  return APPS.find((a) => a.upstreamId === rootId);
}
