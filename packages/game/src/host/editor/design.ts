import type { designClient as standalone } from "../../../../../studio/src/design/designClient";

type DesignActions = "createProject" | "listTemplates" | "listProjects" | "listSkills" | "downloadExport";

// The shell can open existing projects. It has no catalog, creation or export
// API for another product. Preserve the caller's error path for these requests.
async function unavailable(): Promise<never> {
  throw new Error("This action requires Design Studio.");
}

export const designClient: Pick<typeof standalone, DesignActions> = {
  createProject: unavailable,
  listTemplates: unavailable,
  listProjects: unavailable,
  listSkills: unavailable,
  downloadExport: unavailable,
};
