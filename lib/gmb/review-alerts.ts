import "server-only";
import { createHash } from "node:crypto";

export function reviewLocationKey(workspaceId: string, accountName: string, locationName: string): string {
  if (!/^accounts\/[0-9]{1,100}$/.test(accountName) || !/^locations\/[0-9]{1,100}$/.test(locationName)) throw new Error("Invalid location.");
  return createHash("sha256").update(workspaceId + "/" + accountName + "/" + locationName).digest("hex");
}
