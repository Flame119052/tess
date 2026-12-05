import { type ServerConfig } from "@t3tools/contracts";

// Guest creation needs the removed hosted tunnel. The schema stays decodable for old projections,
// but no environment in this fork can offer a new guest link.
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
      }
    | undefined,
) {
  void permitted;
  void config;
  return false;
}
