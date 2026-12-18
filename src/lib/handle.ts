import { z } from "zod";

export const HandleSchema = z.object({
  kind: z.enum(["linkedin", "x", "github", "site", "other"]),
  value: z.string().trim().min(1),
}).transform((handle, ctx) => {
  if (handle.kind !== "linkedin") return handle;
  const { value } = handle;
  const address = /^https?:\/\//i.test(value) ? value : "https://" + value;
  const url = URL.canParse(address) ? new URL(address) : null;
  if (!url || !/^(?:www\.|[a-z]{2}\.)?linkedin\.com$/i.test(url.hostname) ||
      url.username || url.password || url.port || !url.pathname.replace(/\/+$/, "")) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid LinkedIn URL" });
    return z.NEVER;
  }
  const path = url.pathname.replace(/\/+$/, "").toLowerCase();
  return { kind: handle.kind, value: "https://www.linkedin.com" + path };
});
export type Handle = z.infer<typeof HandleSchema>;
