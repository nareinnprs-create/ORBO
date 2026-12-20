import { IconX } from "@tabler/icons-react";
import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { client } from "@/lib/client";
import { queryClient } from "@/query-client";

/**
 * G42 - a small survey prompt driven by the server's category catalogue.
 *
 * The server owns the cooldown: `/api/surveys/availability` says which categories this person may
 * be asked now. This card asks the `pulse` category ("How is ORBO working for you?") only when it
 * is available, posts the score to `/api/surveys`, and then draws nothing - the cooldown is the
 * server's to enforce on the next visit, and a failed write leaves the card dismissable.
 *
 * A `feature` probe can be attached with `category`/`question` by a surface that wants one; the
 * default pulse is what the home screen mounts.
 */

export type SurveyCategoryAvailability = {
  category: "post_turn" | "pulse" | "feature" | "onboarding";
  label: string;
  scale: "thumbs" | "score" | "text";
  cooldownMs: number;
  available: boolean;
  lastAnsweredAt: string | null;
};

export const surveyKeys = {
  all: ["surveys"] as const,
  availability: () => [...surveyKeys.all, "availability"] as const,
};

export function surveyAvailabilityQueryOptions() {
  return queryOptions({
    queryKey: surveyKeys.availability(),
    staleTime: 60_000,
    queryFn: async (): Promise<SurveyCategoryAvailability[]> => {
      const body = await client<{ categories: SurveyCategoryAvailability[] }>(
        "/api/surveys/availability",
        "categories",
        { fallback: "Could not load survey availability." },
      );
      return Array.isArray(body) ? body : [];
    },
  });
}

export function SurveyPrompt({
  category = "pulse",
  question = "How is ORBO working for you?",
}: {
  category?: "pulse" | "feature";
  question?: string;
}) {
  const { data } = useQuery(surveyAvailabilityQueryOptions());
  const [hidden, setHidden] = useState(false);
  const submit = useMutation({
    mutationFn: (score: number) =>
      client("/api/surveys", "response", {
        method: "POST",
        body: { category, score },
        fallback: "Could not save your answer.",
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: surveyKeys.availability(),
      });
    },
  });

  const availability = data?.find((entry) => entry.category === category);
  if (hidden || !availability?.available) return null;

  return (
    <section
      aria-label="Quick question"
      className="mt-6 flex w-full max-w-md flex-col items-center gap-2 rounded-lg border border-border bg-card p-4 text-center"
      data-testid="survey-prompt"
    >
      <p className="text-sm font-medium">{question}</p>
      <div className="flex gap-1">
        {[1, 2, 3, 4, 5].map((score) => (
          <button
            aria-label={`Score ${score} out of 5`}
            className="grid size-8 place-items-center rounded-full border border-border text-xs transition-colors hover:border-diya-rich-teal hover:bg-diya-rich-teal/10 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            disabled={submit.isPending}
            key={score}
            onClick={() => submit.mutate(score)}
            type="button"
          >
            {score}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Button onClick={() => setHidden(true)} size="xs" variant="ghost">
          <IconX aria-hidden="true" className="size-3" />
          Not now
        </Button>
      </div>
    </section>
  );
}
