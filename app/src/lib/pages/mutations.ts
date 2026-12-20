import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client, RequestError } from "@/lib/client";
import type {
  ArtifactRecord,
  PageRecord,
  PdfReceipt,
  SpaceRecord,
} from "./queries";
import { pagesKeys } from "./queries";

const FALLBACK = "That change could not be saved.";

function invalidatePages(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: pagesKeys.all });
}

export function createSpaceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: { name: string; description?: string }) => {
      const response = await client("/api/spaces", {
        method: "POST",
        body: variables,
        fallback: FALLBACK,
      });
      return ((await response.json()) as { space: SpaceRecord }).space;
    },
    onSuccess: () => invalidatePages(queryClient),
  });
}

export function updateSpaceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      spaceId: string;
      name?: string;
      description?: string;
    }) => {
      const { spaceId, ...patch } = variables;
      const response = await client(
        `/api/spaces/${encodeURIComponent(spaceId)}`,
        { method: "PATCH", body: patch, fallback: FALLBACK },
      );
      return (await response.json()) as { space: SpaceRecord };
    },
    onSuccess: () => invalidatePages(queryClient),
  });
}

export function deleteSpaceMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (spaceId: string) =>
      client(`/api/spaces/${encodeURIComponent(spaceId)}`, {
        method: "DELETE",
        fallback: FALLBACK,
      }),
    onSuccess: () => invalidatePages(queryClient),
  });
}

export function createPageMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      spaceId: string;
      title: string;
      content?: string;
      parentId?: string | null;
    }) => {
      const { spaceId, ...body } = variables;
      const response = await client(
        `/api/spaces/${encodeURIComponent(spaceId)}/pages`,
        { method: "POST", body, fallback: FALLBACK },
      );
      return ((await response.json()) as { page: PageRecord }).page;
    },
    onSuccess: () => invalidatePages(queryClient),
  });
}

export type SavePageInput = {
  spaceId: string;
  pageId: string;
  title?: string;
  content?: string;
  parentId?: string | null;
  expectedRevision: number;
  signal?: AbortSignal;
};

/**
 * Autosave's one write. A 409 carries the server's reload sentence and is how the
 * editor learns someone else changed the page; it is rethrown as a RequestError
 * with status 409 so the autosave controller can show the conflict state.
 */
export function savePageMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: SavePageInput): Promise<PageRecord> => {
      const { spaceId, pageId, signal, ...patch } = variables;
      const response = await client(
        `/api/spaces/${encodeURIComponent(spaceId)}/pages/${encodeURIComponent(pageId)}`,
        { method: "PATCH", body: patch, fallback: FALLBACK, signal },
      );
      return ((await response.json()) as { page: PageRecord }).page;
    },
    onSuccess: (page) => {
      queryClient.setQueryData(pagesKeys.page(page.spaceId, page.id), page);
      return queryClient.invalidateQueries({
        queryKey: pagesKeys.pages(page.spaceId),
      });
    },
    onError: (error) => {
      if (error instanceof RequestError && error.status === 409)
        void invalidatePages(queryClient);
    },
  });
}

/** G20: rename or move a page from the space home, revision-checked like the editor's save. */
export function movePageMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      spaceId: string;
      pageId: string;
      title?: string;
      parentId?: string | null;
      expectedRevision: number;
    }): Promise<PageRecord> => {
      const { spaceId, pageId, ...patch } = variables;
      const response = await client(
        `/api/spaces/${encodeURIComponent(spaceId)}/pages/${encodeURIComponent(pageId)}`,
        { method: "PATCH", body: patch, fallback: FALLBACK },
      );
      return ((await response.json()) as { page: PageRecord }).page;
    },
    onSuccess: (page) => {
      queryClient.setQueryData(pagesKeys.page(page.spaceId, page.id), page);
      return queryClient.invalidateQueries({
        queryKey: pagesKeys.pages(page.spaceId),
      });
    },
    onError: (error) => {
      if (error instanceof RequestError && error.status === 409)
        void invalidatePages(queryClient);
    },
  });
}

export function deletePageMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: { spaceId: string; pageId: string }) =>
      client(
        `/api/spaces/${encodeURIComponent(variables.spaceId)}/pages/${encodeURIComponent(variables.pageId)}`,
        { method: "DELETE", fallback: FALLBACK },
      ),
    onSuccess: () => invalidatePages(queryClient),
  });
}

export function uploadPdfMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: { spaceId: string; file: File }) => {
      const form = new FormData();
      form.append("file", variables.file, variables.file.name);
      const response = await fetch(
        `/api/spaces/${encodeURIComponent(variables.spaceId)}/files`,
        { method: "POST", credentials: "include", body: form },
      );
      if (!response.ok) {
        const message = await response
          .json()
          .then((body: { error?: string }) => body.error)
          .catch(() => undefined);
        throw new RequestError(
          message ?? "That PDF could not be uploaded.",
          response.status,
          `/api/spaces/${variables.spaceId}/files`,
        );
      }
      return ((await response.json()) as { file: ArtifactRecord }).file;
    },
    onSuccess: () => invalidatePages(queryClient),
  });
}

export function fillPdfMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (variables: {
      spaceId: string;
      fileId: string;
      fields: Record<string, string | boolean>;
      operationKey?: string;
    }): Promise<{ file: ArtifactRecord; receipt: PdfReceipt }> => {
      const response = await client(
        `/api/spaces/${encodeURIComponent(variables.spaceId)}/files/${encodeURIComponent(variables.fileId)}/fill`,
        {
          method: "POST",
          body: {
            fields: variables.fields,
            ...(variables.operationKey
              ? { operationKey: variables.operationKey }
              : {}),
          },
          fallback: FALLBACK,
        },
      );
      return (await response.json()) as {
        file: ArtifactRecord;
        receipt: PdfReceipt;
      };
    },
    onSuccess: () => invalidatePages(queryClient),
  });
}
