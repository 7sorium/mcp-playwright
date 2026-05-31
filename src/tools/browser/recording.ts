import * as fs from 'fs';
import * as path from 'path';
import type { Video } from 'playwright';
import { BrowserToolBase } from './base.js';
import { ToolContext, ToolResponse, createSuccessResponse, createErrorResponse } from '../common/types.js';
import { setGlobalPage, registerConsoleMessage } from '../../toolHandler.js';

interface RecordingState {
  isRecording: boolean;
  outputPath?: string;
  tempDir?: string;
  video?: Video;
}

const recordingState: RecordingState = {
  isRecording: false,
};

export function isRecordingActive(): boolean {
  return recordingState.isRecording;
}

const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 900;

export class StartRecordingTool extends BrowserToolBase {
  async execute(args: { outputPath?: string; width?: number; height?: number }, context: ToolContext): Promise<ToolResponse> {
    return this.safeExecute(context, async (page) => {
      if (recordingState.isRecording) {
        return createErrorResponse(
          `Recording already in progress (output: ${recordingState.outputPath}). Call playwright_stop_recording first.`
        );
      }
      if (!args.outputPath) {
        return createErrorResponse('outputPath is required (absolute file path ending in .webm).');
      }
      if (!context.browser) {
        return createErrorResponse('Browser is not initialized.');
      }

      const outputPath = path.resolve(args.outputPath);
      const outputDir = path.dirname(outputPath);
      await fs.promises.mkdir(outputDir, { recursive: true });

      const width = args.width ?? DEFAULT_WIDTH;
      const height = args.height ?? DEFAULT_HEIGHT;

      const oldContext = page.context();
      let storageState: Awaited<ReturnType<typeof oldContext.storageState>> | undefined;
      try {
        storageState = await oldContext.storageState();
      } catch {
        storageState = undefined;
      }
      const oldUserAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);

      const tempDir = await fs.promises.mkdtemp(path.join(outputDir, '.rec-'));

      await oldContext.close();

      const newContext = await context.browser.newContext({
        ...(storageState && { storageState }),
        ...(oldUserAgent && { userAgent: oldUserAgent }),
        viewport: { width, height },
        deviceScaleFactor: 1,
        recordVideo: {
          dir: tempDir,
          size: { width, height },
        },
      });

      const newPage = await newContext.newPage();
      await registerConsoleMessage(newPage);
      setGlobalPage(newPage);

      recordingState.isRecording = true;
      recordingState.outputPath = outputPath;
      recordingState.tempDir = tempDir;
      recordingState.video = newPage.video() ?? undefined;

      return createSuccessResponse(
        `Recording started (${width}x${height}) → ${outputPath}. Re-navigate to your page and drive the repro; call playwright_stop_recording to save.`
      );
    });
  }
}

export class StopRecordingTool extends BrowserToolBase {
  async execute(_args: unknown, context: ToolContext): Promise<ToolResponse> {
    return this.safeExecute(context, async (page) => {
      if (!recordingState.isRecording) {
        return createErrorResponse('No recording in progress. Call playwright_start_recording first.');
      }
      if (!context.browser) {
        return createErrorResponse('Browser is not initialized.');
      }

      const video = recordingState.video ?? page.video() ?? undefined;
      const outputPath = recordingState.outputPath!;
      const tempDir = recordingState.tempDir;

      const oldContext = page.context();
      let storageState: Awaited<ReturnType<typeof oldContext.storageState>> | undefined;
      try {
        storageState = await oldContext.storageState();
      } catch {
        storageState = undefined;
      }
      const oldUserAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);

      // Close the recording context so Playwright flushes the video to disk.
      await oldContext.close();

      let savedPath: string | undefined;
      if (video) {
        try {
          await video.saveAs(outputPath);
          savedPath = outputPath;
          await video.delete().catch(() => undefined);
        } catch (err) {
          return createErrorResponse(
            `Failed to save recording to ${outputPath}: ${(err as Error).message}`
          );
        }
      }

      // Best-effort cleanup of the temp dir.
      if (tempDir) {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }

      // Restore a normal (non-recording) context so the session remains usable.
      const restoredContext = await context.browser.newContext({
        ...(storageState && { storageState }),
        ...(oldUserAgent && { userAgent: oldUserAgent }),
        viewport: { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT },
        deviceScaleFactor: 1,
      });
      const restoredPage = await restoredContext.newPage();
      await registerConsoleMessage(restoredPage);
      setGlobalPage(restoredPage);

      recordingState.isRecording = false;
      recordingState.outputPath = undefined;
      recordingState.tempDir = undefined;
      recordingState.video = undefined;

      if (!savedPath) {
        return createErrorResponse(
          'Recording stopped but no video file was produced. Browser session restored.'
        );
      }
      return createSuccessResponse(
        `Recording saved → ${savedPath}. Browser session restored; you can continue driving.`
      );
    });
  }
}
