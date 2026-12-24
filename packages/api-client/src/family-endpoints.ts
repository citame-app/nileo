import { familyMembersSchema, type SaveFamilyMember } from "@sob/contracts";
import type { ApiClient } from "./client";

/** `own` is the signed-in client; otherwise the id of the client record the salon is viewing. */
export type FamilyScope = "own" | { clientId: string };

export const familyQueryKey = (scope: FamilyScope) =>
  ["family", scope === "own" ? "own" : scope.clientId] as const;

const base = (scope: FamilyScope) =>
  scope === "own" ? "/me/family" : `/admin/client-family/${scope.clientId}`;

export function familyEndpoints(client: ApiClient) {
  return {
    list: (scope: FamilyScope, signal?: AbortSignal) =>
      client.get(base(scope), familyMembersSchema, { signal }),
    add: (scope: FamilyScope, input: SaveFamilyMember) =>
      client.post(base(scope), input, familyMembersSchema),
    update: (scope: FamilyScope, id: string, input: SaveFamilyMember) =>
      client.put(`${base(scope)}/${id}`, input, familyMembersSchema),
    archive: (scope: FamilyScope, id: string) =>
      client.delete(`${base(scope)}/${id}`, familyMembersSchema),
  };
}
