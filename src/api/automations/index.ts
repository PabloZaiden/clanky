import { defineRoutes } from "@/platform/server";
import { crudRoutes } from "./crud";
import { runsRoutes } from "./runs";
import { transcriptRoutes } from "./transcripts";
import { automationAttachmentUploadRoutes } from "../attachment-upload-routes";

export const automationsRoutes = defineRoutes({
  ...crudRoutes,
  ...runsRoutes,
  ...transcriptRoutes,
  ...automationAttachmentUploadRoutes,
});
