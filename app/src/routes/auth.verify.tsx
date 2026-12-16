import { createFileRoute } from "@tanstack/react-router";
import { VerifyPage, validateVerifySearch } from "../components/VerifyPage";

// The path the backend mails in an email-change link (MAGIC_LINK_VERIFY_PATH).
export const Route = createFileRoute("/auth/verify")({
  validateSearch: validateVerifySearch,
  head: () => ({ meta: [{ title: "Confirm email change · Reading Lite" }] }),
  component: AuthVerifyPage,
});

function AuthVerifyPage() {
  const { purpose } = Route.useSearch();
  return <VerifyPage purpose={purpose} />;
}
