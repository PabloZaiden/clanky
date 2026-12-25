import { defineRoutes } from "@/platform/server";
import { crudRoutes } from "./crud";
import { generationRoutes } from "./generation";
import { runsRoutes } from "./runs";
import { transferRoutes } from "./transfer";
import { transcriptRoutes } from "./transcripts";
import { automationAttachmentUploadRoutes } from "../attachment-upload-routes";

export const automationsRoutes = defineRoutes({
  ...crudRoutes,
  ...generationRoutes,
  ...runsRoutes,
  ...transferRoutes,
  ...transcriptRoutes,
  ...automationAttachmentUploadRoutes,
});
