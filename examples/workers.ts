import {
  attachBrowserRunPage,
  launchBrowserRun,
  type BrowserRunOptions,
} from '@tontoko/jev-browser/workers';

export interface WorkerEnv {
  BROWSER: unknown;
}

export async function snapshotAttachedPage(page: unknown, url: string): Promise<{ url: string; elements: number }> {
  const browser = attachBrowserRunPage(page, { captureDialogs: true });
  try {
    await browser.goto(url);
    const snapshot = await browser.snapshot();
    return { url: snapshot.url, elements: snapshot.elements.length };
  } finally {
    await browser.close();
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const targetUrl = new URL(request.url).searchParams.get('url') ?? 'https://example.com';
    const options: BrowserRunOptions = {
      keepAlive: 60_000,
      contextOptions: {
        viewport: { width: 1280, height: 720 },
      },
    };

    const { browser, sessionId } = await launchBrowserRun(env.BROWSER, options);
    try {
      await browser.goto(targetUrl);
      const snapshot = await browser.snapshot();
      return Response.json({
        sessionId,
        url: snapshot.url,
        elements: snapshot.elements.length,
      });
    } finally {
      await browser.close();
    }
  },
};
