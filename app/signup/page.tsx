import type { Metadata } from "next";
import { AuthForm } from "@/components/auth-form";

export const metadata: Metadata = { title: "Create account | RankPulse" };

type SearchParams = Promise<{ error?: string; message?: string }>;

export default async function SignupPage({ searchParams }: { searchParams: SearchParams }) {
  const { error, message } = await searchParams;
  return <AuthForm mode="signup" error={error} message={message} />;
}
