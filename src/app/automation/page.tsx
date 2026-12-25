import { redirect } from "next/navigation";

export default function AutomationRedirect() {
  redirect("/operator?tab=log");
}
