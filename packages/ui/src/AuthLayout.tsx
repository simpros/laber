import type { ReactNode } from "react";

export interface AuthLayoutProps {
  title: string;
  subtitle: string;
  children: ReactNode;
}

export default function AuthLayout({
  title,
  subtitle,
  children,
}: AuthLayoutProps) {
  return (
    <div className="flex min-h-dvh items-center justify-center pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]">
      <div className="animate-rise w-full max-w-sm">
        <div className="mb-8 text-center">
          <div className="bg-accent shadow-accent/30 mx-auto mb-4 flex h-11 w-11 items-center justify-center rounded-xl font-mono text-xl font-bold text-white shadow-lg">
            {title.charAt(0)}
          </div>
          <h1 className="font-mono text-2xl font-bold tracking-tight">
            {title}
          </h1>
          <p className="text-text-secondary mt-1 text-sm">{subtitle}</p>
        </div>
        {children}
      </div>
    </div>
  );
}
