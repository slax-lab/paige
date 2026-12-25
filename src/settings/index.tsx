import { AccountSettings } from "../account";
import type { AccountState } from "../commands";
import { AiSettings } from "../learn";

export function Settings(_props: { account: AccountState }) {
  return (
    <>
      <AccountSettings />
      <AiSettings />
    </>
  );
}
