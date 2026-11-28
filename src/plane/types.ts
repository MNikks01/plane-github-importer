/** The slices of Plane REST API v1 objects the importer uses (developers.plane.so/api-reference). */
export interface PlaneState { id: string; name: string; group: string; default?: boolean }
export interface PlaneLabel { id: string; name: string }
export interface PlaneMember { id: string; email: string | null; display_name: string }

export interface WorkItemInput {
  name: string;
  description_html: string;
  state?: string;
  labels: string[];
  assignees: string[];
  /** Documented as a settable body field on create. */
  created_by?: string;
  external_id: string;
  external_source: string;
}

export interface CommentInput { comment_html: string; external_id: string; external_source: string }

/**
 * Plane access for one importer. Create calls may answer 409 when an object with the same
 * external_id/external_source already exists; callers adopt the existing object (see importer/run.ts).
 */
export interface PlaneClient {
  listStates(ws: string, project: string): Promise<PlaneState[]>;
  listLabels(ws: string, project: string): Promise<PlaneLabel[]>;
  createLabel(ws: string, project: string, input: { name: string; color: string; external_id: string; external_source: string }): Promise<string>;
  listMembers(ws: string): Promise<PlaneMember[]>;
  findWorkItem(ws: string, project: string, externalSource: string, externalId: string): Promise<string | null>;
  createWorkItem(ws: string, project: string, input: WorkItemInput): Promise<string>;
  updateWorkItem(ws: string, project: string, id: string, patch: Partial<WorkItemInput>): Promise<void>;
  findComment(ws: string, project: string, workItemId: string, externalSource: string, externalId: string): Promise<string | null>;
  createComment(ws: string, project: string, workItemId: string, input: CommentInput): Promise<string>;
  updateComment(ws: string, project: string, workItemId: string, commentId: string, patch: Partial<CommentInput>): Promise<void>;
  findLink(ws: string, project: string, workItemId: string, url: string): Promise<string | null>;
  createLink(ws: string, project: string, workItemId: string, input: { url: string; title: string }): Promise<string>;
}

export const EXTERNAL_SOURCE = 'github';
