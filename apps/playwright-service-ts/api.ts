import express, { Request, Response } from 'express';
import bodyParser from 'body-parser';
import { chromium, Browser, BrowserContext, Route, Request as PlaywrightRequest, Page } from 'patchright';
import dotenv from 'dotenv';
import UserAgent from 'user-agents';
import { getError } from './helpers/get_error';

dotenv.config();

const app = express();
const port = process.env.PORT || 3003;

app.use(bodyParser.json());

const BLOCK_MEDIA = (process.env.BLOCK_MEDIA || 'False').toUpperCase() === 'TRUE';
const MAX_CONCURRENT_PAGES = Math.max(1, Number.parseInt(process.env.MAX_CONCURRENT_PAGES ?? '10', 10) || 10);
const LOG_LEVEL = process.env.LOG_LEVEL || 'INFO'; // DEBUG, INFO, WARN, ERROR

const PROXY_SERVER = process.env.PROXY_SERVER || null;
const PROXY_USERNAME = process.env.PROXY_USERNAME || null;
const PROXY_PASSWORD = process.env.PROXY_PASSWORD || null;

// Logging utility
const log = {
  debug: (...args: any[]) => {
    if (['DEBUG'].includes(LOG_LEVEL)) {
      console.log(`[DEBUG] [${new Date().toISOString()}]`, ...args);
    }
  },
  info: (...args: any[]) => {
    if (['DEBUG', 'INFO'].includes(LOG_LEVEL)) {
      console.log(`[INFO] [${new Date().toISOString()}]`, ...args);
    }
  },
  warn: (...args: any[]) => {
    if (['DEBUG', 'INFO', 'WARN'].includes(LOG_LEVEL)) {
      console.warn(`[WARN] [${new Date().toISOString()}]`, ...args);
    }
  },
  error: (...args: any[]) => {
    console.error(`[ERROR] [${new Date().toISOString()}]`, ...args);
  }
};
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
  log.info('Initializing browser with Patchright...');
  const startTime = Date.now();
  
  browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
      '--disable-site-isolation-trials'
    ]
  });
  
  const duration = Date.now() - startTime;
  log.info(`Browser initialized successfully in ${duration}ms`);
  log.debug('Browser version:', await browser.version());
};

const createContext = async (skipTlsVerification: boolean = false) => {
  log.debug('Creating browser context...');
  const userAgent = new UserAgent({ deviceCategory: 'desktop' }).toString();
  const viewport = { width: 1920, height: 1080 };

  log.debug(`User-Agent: ${userAgent}`);
  log.debug(`Viewport: ${viewport.width}x${viewport.height}`);
  log.debug(`Skip TLS Verification: ${skipTlsVerification}`);

  const contextOptions: any = {
    userAgent,
    viewport,
    ignoreHTTPSErrors: skipTlsVerification,
    locale: 'en-US',
    timezoneId: 'America/New_York',
    permissions: [],
    extraHTTPHeaders: {
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
      'DNT': '1',
      'Connection': 'keep-alive',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Cache-Control': 'max-age=0'
    }
  };

  if (PROXY_SERVER && PROXY_USERNAME && PROXY_PASSWORD) {
    log.info(`Using authenticated proxy: ${PROXY_SERVER} (user: ${PROXY_USERNAME})`);
    contextOptions.proxy = {
      server: PROXY_SERVER,
      username: PROXY_USERNAME,
      password: PROXY_PASSWORD,
    };
  } else if (PROXY_SERVER) {
    log.info(`Using unauthenticated proxy: ${PROXY_SERVER}`);
    contextOptions.proxy = {
      server: PROXY_SERVER,
    };
  } else {
    log.warn('No proxy configured - requests will use direct connection');
  }

  const startTime = Date.now();
  const newContext = await browser.newContext(contextOptions);
  log.debug(`Browser context created in ${Date.now() - startTime}ms`);

  // Add initialization scripts to mask automation
  log.debug('Injecting stealth scripts...');
  await newContext.addInitScript(() => {
    // Override the navigator.webdriver property
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
    });

    // Mock plugins and mimeTypes
    Object.defineProperty(navigator, 'plugins', {
      get: () => [1, 2, 3, 4, 5],
    });

    Object.defineProperty(navigator, 'mimeTypes', {
      get: () => [1, 2, 3, 4],
    });

    // Mock languages
    Object.defineProperty(navigator, 'languages', {
      get: () => ['en-US', 'en'],
    });

    // Override permissions
    const originalQuery = window.navigator.permissions.query;
    window.navigator.permissions.query = (parameters: any) => (
      parameters.name === 'notifications' ?
        Promise.resolve({ state: Notification.permission } as PermissionStatus) :
        originalQuery(parameters)
    );

    // Add chrome runtime object
    (window as any).chrome = {
      runtime: {},
    };
  });

  if (BLOCK_MEDIA) {
    log.info('Media blocking enabled');
    await newContext.route('**/*.{png,jpg,jpeg,gif,svg,mp3,mp4,avi,flac,ogg,wav,webm}', async (route: Route, request: PlaywrightRequest) => {
      log.debug(`Blocked media: ${request.url()}`);
      await route.abort();
    });
  }

  // Intercept all requests to avoid loading ads
  let blockedAds = 0;
  await newContext.route('**/*', (route: Route, request: PlaywrightRequest) => {
    const requestUrl = new URL(request.url());
    const hostname = requestUrl.hostname;

    if (AD_SERVING_DOMAINS.some(domain => hostname.includes(domain))) {
      blockedAds++;
      log.debug(`Blocked ad domain #${blockedAds}: ${hostname}`);
      return route.abort();
    }
    return route.continue();
  });
  
  log.info('Browser context ready with stealth configuration');
  return newContext;
};

const shutdownBrowser = async () => {
  if (browser) {
    log.info('Shutting down browser...');
    await browser.close();
    log.info('Browser closed successfully');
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
  const startTime = Date.now();
  log.info(`Navigating to: ${url}`);
  log.debug(`Navigation config - waitUntil: ${waitUntil}, timeout: ${timeout}ms, checkSelector: ${checkSelector || 'none'}`);
  
  // Add a small random delay before navigation to appear more human-like
  const randomDelay = Math.random() * 1000 + 500;
  log.debug(`Adding human-like delay: ${randomDelay.toFixed(0)}ms`);
  await page.waitForTimeout(randomDelay);
  
  // Use domcontentloaded instead of load for faster and more reliable results
  log.debug('Starting page navigation...');
  const navStartTime = Date.now();
  const response = await page.goto(url, { 
    waitUntil: 'domcontentloaded',
    timeout 
  });
  const navDuration = Date.now() - navStartTime;
  log.info(`Page navigation completed in ${navDuration}ms`);

  // Wait a bit for dynamic content
  const additionalWait = waitAfterLoad > 0 ? waitAfterLoad : 2000;
  log.debug(`Waiting ${additionalWait}ms for dynamic content...`);
  await page.waitForTimeout(additionalWait);

  if (checkSelector) {
    try {
      log.debug(`Waiting for selector: ${checkSelector}`);
      const selectorStartTime = Date.now();
      await page.waitForSelector(checkSelector, { timeout });
      log.info(`Selector found in ${Date.now() - selectorStartTime}ms`);
    } catch (error) {
      log.error(`Required selector not found: ${checkSelector}`);
      throw new Error('Required selector not found');
    }
  }

  let headers = null, content = await page.content();
  let ct: string | undefined = undefined;
  if (response) {
    headers = await response.allHeaders();
    ct = Object.entries(headers).find(([key]) => key.toLowerCase() === "content-type")?.[1];
    const statusCode = response.status();
    log.info(`Response status: ${statusCode}, content-type: ${ct || 'unknown'}`);
    log.debug(`Response headers:`, headers);
    
    if (ct && (ct.toLowerCase().includes("application/json") || ct.toLowerCase().includes("text/plain"))) {
      log.debug('Detected JSON/plain text response, reading body directly');
      content = (await response.body()).toString("utf8"); // TODO: determine real encoding
    }
  } else {
    log.warn('No response received from page.goto');
  }

  const totalDuration = Date.now() - startTime;
  const contentLength = content.length;
  log.info(`Scrape completed in ${totalDuration}ms, content size: ${(contentLength / 1024).toFixed(2)}KB`);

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

  log.info(`Executing ${actions.length} actions...`);
  const actionStartTime = Date.now();

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    const actionItemStartTime = Date.now();
    log.info(`Action ${i + 1}/${actions.length}: ${action.type}`);

    try {
      switch (action.type) {
        case 'wait':
          if (action.milliseconds) {
            log.debug(`  Waiting ${action.milliseconds}ms`);
            await page.waitForTimeout(action.milliseconds);
          } else if (action.selector) {
            log.debug(`  Waiting for selector: ${action.selector}`);
            await page.waitForSelector(action.selector, { timeout: 30000 });
          }
          break;

        case 'click':
          log.debug(`  Clicking: ${action.selector}${action.all ? ' (all elements)' : ''}`);
          if (action.all) {
            const elements = await page.$$(action.selector);
            log.debug(`  Found ${elements.length} elements to click`);
            for (const element of elements) {
              await element.click();
            }
          } else {
            await page.click(action.selector);
          }
          break;

        case 'screenshot':
          log.debug(`  Taking screenshot (fullPage: ${action.fullPage ?? false})`);
          const screenshot = await page.screenshot({
            fullPage: action.fullPage ?? false,
            type: 'png',
            ...(action.quality && { quality: action.quality }),
          });
          const screenshotSize = (screenshot.length / 1024).toFixed(2);
          log.info(`  Screenshot captured: ${screenshotSize}KB`);
          results.screenshots.push(screenshot.toString('base64'));
          break;

        case 'write':
          log.debug(`  Writing text: ${action.text.substring(0, 50)}...`);
          // Find the focused element or last clicked input
          await page.keyboard.type(action.text);
          break;

        case 'press':
          log.debug(`  Pressing key: ${action.key}`);
          await page.keyboard.press(action.key);
          break;

        case 'scroll':
          if (action.selector) {
            log.debug(`  Scrolling to selector: ${action.selector}`);
            await page.locator(action.selector).scrollIntoViewIfNeeded();
          } else {
            const direction = action.direction ?? 'down';
            log.debug(`  Scrolling ${direction}`);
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
          log.debug(`  Scraping current page content`);
          const html = await page.content();
          const currentUrl = page.url();
          const htmlSize = (html.length / 1024).toFixed(2);
          log.info(`  Scraped ${htmlSize}KB from ${currentUrl}`);
          results.scrapes.push({ url: currentUrl, html });
          break;

        case 'executeJavascript':
          log.debug(`  Executing JavaScript: ${action.script.substring(0, 50)}...`);
          const jsResult = await page.evaluate((script) => {
            // eslint-disable-next-line no-eval
            return eval(script);
          }, action.script);
          log.debug(`  JavaScript returned type: ${typeof jsResult}`);
          results.javascriptReturns.push({
            type: typeof jsResult,
            value: jsResult,
          });
          break;

        case 'pdf':
          log.debug(`  Generating PDF (format: ${action.format ?? 'Letter'})`);
          const pdf = await page.pdf({
            format: (action.format ?? 'Letter') as any,
            landscape: action.landscape ?? false,
            scale: action.scale ?? 1,
            printBackground: true,
          });
          const pdfSize = (pdf.length / 1024).toFixed(2);
          log.info(`  PDF generated: ${pdfSize}KB`);
          results.pdfs.push(pdf.toString('base64'));
          break;

        default:
          log.warn(`  Unknown action type: ${(action as any).type}`);
      }
      
      const actionItemDuration = Date.now() - actionItemStartTime;
      log.debug(`  Action completed in ${actionItemDuration}ms`);
    } catch (error) {
      log.error(`  Error executing action ${action.type}:`, error);
      throw new Error(`Action ${action.type} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  const totalActionsDuration = Date.now() - actionStartTime;
  log.info(`All actions completed in ${totalActionsDuration}ms. Results: ${results.screenshots.length} screenshots, ${results.scrapes.length} scrapes, ${results.javascriptReturns.length} JS returns, ${results.pdfs.length} PDFs`);
  return results;
};

app.get('/health', async (req: Request, res: Response) => {
  try {
    log.debug('Health check requested');
    if (!browser) {
      log.info('Browser not initialized, initializing for health check...');
      await initializeBrowser();
    }
    
    const testContext = await createContext();
    const testPage = await testContext.newPage();
    await testPage.close();
    await testContext.close();
    
    const activePages = MAX_CONCURRENT_PAGES - pageSemaphore.getAvailablePermits();
    const queueLength = pageSemaphore.getQueueLength();
    
    log.info(`Health check passed - Active pages: ${activePages}/${MAX_CONCURRENT_PAGES}, Queue: ${queueLength}`);
    
    res.status(200).json({ 
      status: 'healthy',
      maxConcurrentPages: MAX_CONCURRENT_PAGES,
      activePages,
      queueLength,
      proxyEnabled: !!PROXY_SERVER,
      blockMedia: BLOCK_MEDIA,
      logLevel: LOG_LEVEL
    });
  } catch (error) {
    log.error('Health check failed:', error);
    res.status(503).json({ 
      status: 'unhealthy', 
      error: error instanceof Error ? error.message : 'Unknown error occurred'
    });
  }
});

app.post('/scrape', async (req: Request, res: Response) => {
  const requestId = `req-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const requestStartTime = Date.now();
  
  const { url, wait_after_load = 0, timeout = 15000, headers, check_selector, skip_tls_verification = false, actions }: UrlModel = req.body;

  log.info(`================= Scrape Request [${requestId}] =================`);
  log.info(`URL: ${url}`);
  log.info(`Wait After Load: ${wait_after_load}ms`);
  log.info(`Timeout: ${timeout}ms`);
  log.info(`Headers: ${headers ? Object.keys(headers).length + ' custom headers' : 'None'}`);
  log.debug(`Header details:`, headers);
  log.info(`Check Selector: ${check_selector ? check_selector : 'None'}`);
  log.info(`Skip TLS Verification: ${skip_tls_verification}`);
  log.info(`Actions: ${actions ? actions.length : 0}`);
  if (actions && actions.length > 0) {
    log.debug(`Action types: ${actions.map(a => a.type).join(', ')}`);
  }
  log.info(`Active pages: ${MAX_CONCURRENT_PAGES - pageSemaphore.getAvailablePermits()}/${MAX_CONCURRENT_PAGES}, Queue: ${pageSemaphore.getQueueLength()}`);
  log.info(`================================================================`);

  if (!url) {
    log.warn(`[${requestId}] Request rejected: URL is required`);
    return res.status(400).json({ error: 'URL is required' });
  }

  if (!isValidUrl(url)) {
    log.warn(`[${requestId}] Request rejected: Invalid URL format`);
    return res.status(400).json({ error: 'Invalid URL' });
  }

  if (!PROXY_SERVER) {
    log.warn('⚠️ WARNING: No proxy server configured. Direct connection may be blocked by target site.');
  }

  if (!browser) {
    log.info('Browser not initialized, initializing now...');
    await initializeBrowser();
  }

  log.info(`[${requestId}] Acquiring page semaphore...`);
  const semaphoreStartTime = Date.now();
  await pageSemaphore.acquire();
  const semaphoreWaitTime = Date.now() - semaphoreStartTime;
  if (semaphoreWaitTime > 1000) {
    log.warn(`[${requestId}] Waited ${semaphoreWaitTime}ms for available page slot`);
  } else {
    log.debug(`[${requestId}] Page slot acquired in ${semaphoreWaitTime}ms`);
  }
  
  let requestContext: BrowserContext | null = null;
  let page: Page | null = null;

  try {
    log.info(`[${requestId}] Creating browser context...`);
    requestContext = await createContext(skip_tls_verification);
    
    log.info(`[${requestId}] Opening new page...`);
    page = await requestContext.newPage();

    if (headers) {
      log.debug(`[${requestId}] Setting ${Object.keys(headers).length} custom headers`);
      await page.setExtraHTTPHeaders(headers);
    }

    log.info(`[${requestId}] Starting page scrape...`);
    const result = await scrapePage(page, url, 'load', wait_after_load, timeout, check_selector);
    const pageError = result.status !== 200 ? getError(result.status) : undefined;

    if (!pageError) {
      log.info(`[${requestId}] ✅ Scrape successful! Status: ${result.status}`);
    } else {
      log.warn(`[${requestId}] 🚨 Scrape completed with non-200 status: ${result.status} ${pageError}`);
    }

    // Execute actions if provided
    let actionResults: ActionResults | undefined;
    if (actions && actions.length > 0) {
      try {
        log.info(`[${requestId}] Executing ${actions.length} actions...`);
        actionResults = await executeActions(page, actions);
        log.info(`[${requestId}] ✅ All actions executed successfully!`);
      } catch (error) {
        log.error(`[${requestId}] ❌ Actions execution failed:`, error);
        return res.status(500).json({
          error: 'Actions execution failed',
          message: error instanceof Error ? error.message : 'Unknown error',
          requestId
        });
      }
    }

    const requestDuration = Date.now() - requestStartTime;
    log.info(`[${requestId}] Request completed successfully in ${requestDuration}ms`);

    res.json({
      content: result.content,
      pageStatusCode: result.status,
      contentType: result.contentType,
      ...(pageError && { pageError }),
      ...(actionResults && { actions: actionResults }),
      requestId,
      duration: requestDuration
    });

  } catch (error) {
    const requestDuration = Date.now() - requestStartTime;
    log.error(`[${requestId}] Scrape error after ${requestDuration}ms:`, error);
    
    // Log additional error details
    if (error instanceof Error) {
      log.error(`[${requestId}] Error name: ${error.name}`);
      log.error(`[${requestId}] Error message: ${error.message}`);
      log.error(`[${requestId}] Error stack:`, error.stack);
    }
    
    res.status(500).json({ 
      error: 'An error occurred while fetching the page.',
      message: error instanceof Error ? error.message : 'Unknown error',
      requestId,
      duration: requestDuration
    });
  } finally {
    log.debug(`[${requestId}] Cleaning up resources...`);
    if (page) {
      await page.close();
      log.debug(`[${requestId}] Page closed`);
    }
    if (requestContext) {
      await requestContext.close();
      log.debug(`[${requestId}] Context closed`);
    }
    pageSemaphore.release();
    log.debug(`[${requestId}] Page slot released`);
  }
});

app.listen(port, () => {
  log.info('='.repeat(60));
  log.info('Playwright Scraper Service Starting...');
  log.info(`Port: ${port}`);
  log.info(`Log Level: ${LOG_LEVEL}`);
  log.info(`Max Concurrent Pages: ${MAX_CONCURRENT_PAGES}`);
  log.info(`Block Media: ${BLOCK_MEDIA}`);
  log.info(`Proxy: ${PROXY_SERVER || 'Disabled'}`);
  log.info('='.repeat(60));
  
  initializeBrowser().then(() => {
    log.info(`✅ Server is ready and listening on port ${port}`);
  }).catch((error) => {
    log.error('Failed to initialize browser:', error);
    process.exit(1);
  });
});

process.on('SIGINT', () => {
  log.info('Received SIGINT, shutting down gracefully...');
  shutdownBrowser().then(() => {
    log.info('Browser closed, exiting');
    process.exit(0);
  });
});

process.on('SIGTERM', () => {
  log.info('Received SIGTERM, shutting down gracefully...');
  shutdownBrowser().then(() => {
    log.info('Browser closed, exiting');
    process.exit(0);
  });
});
