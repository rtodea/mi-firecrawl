import express, { Request, Response } from 'express';
import bodyParser from 'body-parser';
import { chromium, Browser, BrowserContext, Route, Request as PlaywrightRequest, Page } from 'playwright';
import dotenv from 'dotenv';
import UserAgent from 'user-agents';
import { getError } from './helpers/get_error';

dotenv.config();

const app = express();
const port = process.env.PORT || 3003;

app.use(bodyParser.json());

const BLOCK_MEDIA = (process.env.BLOCK_MEDIA || 'False').toUpperCase() === 'TRUE';
const MAX_CONCURRENT_PAGES = Math.max(1, Number.parseInt(process.env.MAX_CONCURRENT_PAGES ?? '10', 10) || 10);

const PROXY_SERVER = process.env.PROXY_SERVER || null;
const PROXY_USERNAME = process.env.PROXY_USERNAME || null;
const PROXY_PASSWORD = process.env.PROXY_PASSWORD || null;
class Semaphore {
  private permits: number;
  private queue: (() => void)[] = [];

  constructor(permits: number) {
    this.permits = permits;
  }

  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    this.permits++;
    if (this.queue.length > 0) {
      const nextResolve = this.queue.shift();
      if (nextResolve) {
        this.permits--;
        nextResolve();
      }
    }
  }

  getAvailablePermits(): number {
    return this.permits;
  }

  getQueueLength(): number {
    return this.queue.length;
  }
}
const pageSemaphore = new Semaphore(MAX_CONCURRENT_PAGES);

const AD_SERVING_DOMAINS = [
  'doubleclick.net',
  'adservice.google.com',
  'googlesyndication.com',
  'googletagservices.com',
  'googletagmanager.com',
  'google-analytics.com',
  'adsystem.com',
  'adservice.com',
  'adnxs.com',
  'ads-twitter.com',
  'facebook.net',
  'fbcdn.net',
  'amazon-adsystem.com'
];

// Action type definitions
type WaitAction = {
  type: 'wait';
  milliseconds?: number;
  selector?: string;
};

type ClickAction = {
  type: 'click';
  selector: string;
  all?: boolean;
};

type ScreenshotAction = {
  type: 'screenshot';
  fullPage?: boolean;
  quality?: number;
};

type WriteAction = {
  type: 'write';
  text: string;
};

type PressAction = {
  type: 'press';
  key: string;
};

type ScrollAction = {
  type: 'scroll';
  direction?: 'up' | 'down';
  selector?: string;
};

type ScrapeAction = {
  type: 'scrape';
};

type ExecuteJavascriptAction = {
  type: 'executeJavascript';
  script: string;
};

type PdfAction = {
  type: 'pdf';
  landscape?: boolean;
  scale?: number;
  format?: 'A0' | 'A1' | 'A2' | 'A3' | 'A4' | 'A5' | 'A6' | 'Letter' | 'Legal' | 'Tabloid' | 'Ledger';
};

type Action = WaitAction | ClickAction | ScreenshotAction | WriteAction | PressAction | ScrollAction | ScrapeAction | ExecuteJavascriptAction | PdfAction;

interface ScrapeActionContent {
  url: string;
  html: string;
}

interface ActionResults {
  screenshots: string[];
  scrapes: ScrapeActionContent[];
  javascriptReturns: { type: string; value: unknown }[];
  pdfs: string[];
}

interface UrlModel {
  url: string;
  wait_after_load?: number;
  timeout?: number;
  headers?: { [key: string]: string };
  check_selector?: string;
  skip_tls_verification?: boolean;
  actions?: Action[];
}

let browser: Browser;

const initializeBrowser = async () => {
  browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu'
    ]
  });
};

const createContext = async (skipTlsVerification: boolean = false) => {
  const userAgent = new UserAgent().toString();
  const viewport = { width: 1280, height: 800 };

  const contextOptions: any = {
    userAgent,
    viewport,
    ignoreHTTPSErrors: skipTlsVerification,
  };

  if (PROXY_SERVER && PROXY_USERNAME && PROXY_PASSWORD) {
    contextOptions.proxy = {
      server: PROXY_SERVER,
      username: PROXY_USERNAME,
      password: PROXY_PASSWORD,
    };
  } else if (PROXY_SERVER) {
    contextOptions.proxy = {
      server: PROXY_SERVER,
    };
  }

  const newContext = await browser.newContext(contextOptions);

  if (BLOCK_MEDIA) {
    await newContext.route('**/*.{png,jpg,jpeg,gif,svg,mp3,mp4,avi,flac,ogg,wav,webm}', async (route: Route, request: PlaywrightRequest) => {
      await route.abort();
    });
  }

  // Intercept all requests to avoid loading ads
  await newContext.route('**/*', (route: Route, request: PlaywrightRequest) => {
    const requestUrl = new URL(request.url());
    const hostname = requestUrl.hostname;

    if (AD_SERVING_DOMAINS.some(domain => hostname.includes(domain))) {
      console.log(hostname);
      return route.abort();
    }
    return route.continue();
  });
  
  return newContext;
};

const shutdownBrowser = async () => {
  if (browser) {
    await browser.close();
  }
};

const isValidUrl = (urlString: string): boolean => {
  try {
    new URL(urlString);
    return true;
  } catch (_) {
    return false;
  }
};

const scrapePage = async (page: Page, url: string, waitUntil: 'load' | 'networkidle', waitAfterLoad: number, timeout: number, checkSelector: string | undefined) => {
  console.log(`Navigating to ${url} with waitUntil: ${waitUntil} and timeout: ${timeout}ms`);
  const response = await page.goto(url, { waitUntil, timeout });

  if (waitAfterLoad > 0) {
    await page.waitForTimeout(waitAfterLoad);
  }

  if (checkSelector) {
    try {
      await page.waitForSelector(checkSelector, { timeout });
    } catch (error) {
      throw new Error('Required selector not found');
    }
  }

  let headers = null, content = await page.content();
  let ct: string | undefined = undefined;
  if (response) {
    headers = await response.allHeaders();
    ct = Object.entries(headers).find(([key]) => key.toLowerCase() === "content-type")?.[1];
    if (ct && (ct.toLowerCase().includes("application/json") || ct.toLowerCase().includes("text/plain"))) {
      content = (await response.body()).toString("utf8"); // TODO: determine real encoding
    }
  }

  return {
    content,
    status: response ? response.status() : null,
    headers,
    contentType: ct,
  };
};

const executeActions = async (page: Page, actions: Action[]): Promise<ActionResults> => {
  const results: ActionResults = {
    screenshots: [],
    scrapes: [],
    javascriptReturns: [],
    pdfs: [],
  };

  console.log(`Executing ${actions.length} actions...`);

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    console.log(`Action ${i + 1}/${actions.length}: ${action.type}`);

    try {
      switch (action.type) {
        case 'wait':
          if (action.milliseconds) {
            console.log(`  Waiting ${action.milliseconds}ms`);
            await page.waitForTimeout(action.milliseconds);
          } else if (action.selector) {
            console.log(`  Waiting for selector: ${action.selector}`);
            await page.waitForSelector(action.selector, { timeout: 30000 });
          }
          break;

        case 'click':
          console.log(`  Clicking: ${action.selector}${action.all ? ' (all elements)' : ''}`);
          if (action.all) {
            const elements = await page.$$(action.selector);
            for (const element of elements) {
              await element.click();
            }
          } else {
            await page.click(action.selector);
          }
          break;

        case 'screenshot':
          console.log(`  Taking screenshot (fullPage: ${action.fullPage ?? false})`);
          const screenshot = await page.screenshot({
            fullPage: action.fullPage ?? false,
            type: 'png',
            ...(action.quality && { quality: action.quality }),
          });
          results.screenshots.push(screenshot.toString('base64'));
          break;

        case 'write':
          console.log(`  Writing text: ${action.text.substring(0, 50)}...`);
          // Find the focused element or last clicked input
          await page.keyboard.type(action.text);
          break;

        case 'press':
          console.log(`  Pressing key: ${action.key}`);
          await page.keyboard.press(action.key);
          break;

        case 'scroll':
          if (action.selector) {
            console.log(`  Scrolling to selector: ${action.selector}`);
            await page.locator(action.selector).scrollIntoViewIfNeeded();
          } else {
            const direction = action.direction ?? 'down';
            console.log(`  Scrolling ${direction}`);
            await page.evaluate((dir) => {
              if (dir === 'down') {
                window.scrollBy(0, window.innerHeight);
              } else {
                window.scrollBy(0, -window.innerHeight);
              }
            }, direction);
          }
          break;

        case 'scrape':
          console.log(`  Scraping current page content`);
          const html = await page.content();
          const currentUrl = page.url();
          results.scrapes.push({ url: currentUrl, html });
          break;

        case 'executeJavascript':
          console.log(`  Executing JavaScript: ${action.script.substring(0, 50)}...`);
          const jsResult = await page.evaluate((script) => {
            // eslint-disable-next-line no-eval
            return eval(script);
          }, action.script);
          results.javascriptReturns.push({
            type: typeof jsResult,
            value: jsResult,
          });
          break;

        case 'pdf':
          console.log(`  Generating PDF (format: ${action.format ?? 'Letter'})`);
          const pdf = await page.pdf({
            format: (action.format ?? 'Letter') as any,
            landscape: action.landscape ?? false,
            scale: action.scale ?? 1,
            printBackground: true,
          });
          results.pdfs.push(pdf.toString('base64'));
          break;

        default:
          console.warn(`  Unknown action type: ${(action as any).type}`);
      }
    } catch (error) {
      console.error(`  Error executing action ${action.type}:`, error);
      throw new Error(`Action ${action.type} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  console.log(`Actions completed. Results: ${results.screenshots.length} screenshots, ${results.scrapes.length} scrapes, ${results.javascriptReturns.length} JS returns, ${results.pdfs.length} PDFs`);
  return results;
};

app.get('/health', async (req: Request, res: Response) => {
  try {
    if (!browser) {
      await initializeBrowser();
    }
    
    const testContext = await createContext();
    const testPage = await testContext.newPage();
    await testPage.close();
    await testContext.close();
    
    res.status(200).json({ 
      status: 'healthy',
      maxConcurrentPages: MAX_CONCURRENT_PAGES,
      activePages: MAX_CONCURRENT_PAGES - pageSemaphore.getAvailablePermits()
    });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(503).json({ 
      status: 'unhealthy', 
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

app.post('/scrape', async (req: Request, res: Response) => {
  const { url, wait_after_load = 0, timeout = 15000, headers, check_selector, skip_tls_verification = false, actions }: UrlModel = req.body;

  console.log(`================= Scrape Request =================`);
  console.log(`URL: ${url}`);
  console.log(`Wait After Load: ${wait_after_load}`);
  console.log(`Timeout: ${timeout}`);
  console.log(`Headers: ${headers ? JSON.stringify(headers) : 'None'}`);
  console.log(`Check Selector: ${check_selector ? check_selector : 'None'}`);
  console.log(`Skip TLS Verification: ${skip_tls_verification}`);
  console.log(`Actions: ${actions ? actions.length : 0}`);
  console.log(`==================================================`);

  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  if (!isValidUrl(url)) {
    return res.status(400).json({ error: 'Invalid URL' });
  }

  if (!PROXY_SERVER) {
    console.warn('⚠️ WARNING: No proxy server provided. Your IP address may be blocked.');
  }

  if (!browser) {
    await initializeBrowser();
  }

  await pageSemaphore.acquire();
  
  let requestContext: BrowserContext | null = null;
  let page: Page | null = null;

  try {
    requestContext = await createContext(skip_tls_verification);
    page = await requestContext.newPage();

    if (headers) {
      await page.setExtraHTTPHeaders(headers);
    }

    const result = await scrapePage(page, url, 'load', wait_after_load, timeout, check_selector);
    const pageError = result.status !== 200 ? getError(result.status) : undefined;

    if (!pageError) {
      console.log(`✅ Scrape successful!`);
    } else {
      console.log(`🚨 Scrape failed with status code: ${result.status} ${pageError}`);
    }

    // Execute actions if provided
    let actionResults: ActionResults | undefined;
    if (actions && actions.length > 0) {
      try {
        actionResults = await executeActions(page, actions);
        console.log(`✅ Actions executed successfully!`);
      } catch (error) {
        console.error('❌ Actions execution failed:', error);
        return res.status(500).json({
          error: 'Actions execution failed',
          message: error instanceof Error ? error.message : 'Unknown error'
        });
      }
    }

    res.json({
      content: result.content,
      pageStatusCode: result.status,
      contentType: result.contentType,
      ...(pageError && { pageError }),
      ...(actionResults && { actions: actionResults })
    });

  } catch (error) {
    console.error('Scrape error:', error);
    res.status(500).json({ error: 'An error occurred while fetching the page.' });
  } finally {
    if (page) await page.close();
    if (requestContext) await requestContext.close();
    pageSemaphore.release();
  }
});

app.listen(port, () => {
  initializeBrowser().then(() => {
    console.log(`Server is running on port ${port}`);
  });
});

process.on('SIGINT', () => {
  shutdownBrowser().then(() => {
    console.log('Browser closed');
    process.exit(0);
  });
});
