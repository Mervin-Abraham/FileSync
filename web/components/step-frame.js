"use client";

import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useController } from "@/lib/use-app";

/** A setup screen: optional back button, title, intro, content. */
export function StepFrame({
  title,
  intro,
  children,
  aside,
  back = false,
  wide = false,
}) {
  const app = useController();
  return (
    <section
      className={`mx-auto space-y-7 ${wide ? "max-w-5xl" : "max-w-3xl"}`}
    >
      {back && (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground -ml-2"
          onClick={() => app.back()}
        >
          <ArrowLeft />
          Back
        </Button>
      )}
      <div className="space-y-2">
        <h1 className="text-3xl font-medium text-balance sm:text-4xl">
          {title}
        </h1>
        {intro && (
          <p className="text-muted-foreground max-w-prose text-pretty">
            {intro}
          </p>
        )}
      </div>
      {aside}
      {children}
    </section>
  );
}

export function ErrorNote({ message }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm"
    >
      {message}
    </p>
  );
}
