import { redirect } from "next/navigation";
import { RegisterForm } from "@/features/auth/components/register-form";
import { getSafeRedirectPath, withNextParam } from "@/lib/auth-redirect";
import { requireUnauth } from "@/lib/auth-utils";
import { isEnabled } from "@/lib/features/server";

type PageProps = {
  searchParams: Promise<{ next?: string }>;
};

const Page = async ({ searchParams }: PageProps) => {
  const params = await searchParams;

  await requireUnauth(params.next);
  if (!isEnabled("auth.emailPassword")) {
    redirect(withNextParam("/login", getSafeRedirectPath(params.next)));
  }

  return <RegisterForm next={params.next} />;
};

export default Page;
