import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { gitRepo } from '../tests/helpers/git-repo';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract';

// GY-5117: fixture repositories that are not this one — Python, laid out as services started from their
// own directories and plain packages — so the Map is read on a repository Mainworks does not know.

/** A Railway deploy file: a service answers its health check; a worker (a job) serves nothing. */
const railway = (startCommand: string, worker = false) => `${JSON.stringify({ $schema: 'https://railway.com/railway.schema.json', deploy: { startCommand, ...(worker ? { restartPolicyType: 'ON_FAILURE' } : { healthcheckPath: '/health' }) } }, null, 2)}\n`;
const pad = (index: number) => String(index).padStart(3, '0');

/** A Python store: an API, a worker and a storefront each started from its own directory, and the packages they share. */
export function storeRepository(): Record<string, string> {
  return {
    'api/railway.json': railway('uvicorn app.main:app --host 0.0.0.0 --port $PORT'),
    'api/app/__init__.py': '',
    'api/app/main.py': '"""The store\'s HTTP API."""\nfrom fastapi import FastAPI\n\nfrom .routes import router\n\napp = FastAPI()\napp.include_router(router)\n',
    'api/app/routes.py': '"""Product and cart routes."""\nfrom fastapi import APIRouter\n\nfrom app.billing import charge\nfrom catalogue.products import find\nfrom shared.money import euros\n\nrouter = APIRouter()\n\n\n@router.get("/cart")\ndef cart():\n    return {"total": euros(charge([find("boots")]))}\n',
    'api/app/billing.py': '"""Charges a cart."""\nfrom billing.invoice import total\n\n\ndef charge(lines):\n    return total(lines)\n',
    'worker/railway.json': railway('celery -A tasks worker --loglevel=info', true),
    'worker/tasks.py': '"""Sends the order emails in the background."""\n\n\ndef send(order):\n    return order\n',
    'web/railway.json': railway('gunicorn -w 4 -k uvicorn.workers.UvicornWorker web_app.wsgi:app'),
    'web/web_app/__init__.py': '',
    'web/web_app/wsgi.py': '"""The storefront WSGI app."""\nfrom web_app.views import app\n',
    'web/web_app/views.py': '"""The storefront pages."""\nfrom catalogue.search import query\nfrom shared.money import euros\n\napp = None\n',
    'catalogue/products.py': '"""The products the store sells."""\n\nPRODUCTS = {"boots": 12900, "laces": 900}\n\n\ndef find(sku):\n    return PRODUCTS[sku]\n',
    'catalogue/search.py': '"""Searches the catalogue."""\nfrom catalogue.products import PRODUCTS\n\n\ndef query(text):\n    return [sku for sku in PRODUCTS if text in sku]\n',
    'billing/invoice.py': '"""Totals an invoice."""\nfrom billing.tax import rate\n\n\ndef total(lines):\n    return sum(lines) * (1 + rate())\n',
    'billing/tax.py': '"""The tax rate of a region."""\n\n\ndef rate():\n    return 0.2\n',
    'shipping/rates.py': '"""What a parcel costs to ship."""\n\n\ndef rate(weight):\n    return 490 + 120 * weight\n',
    'shipping/labels.py': '"""The address label of a parcel."""\nfrom shipping.rates import rate\n\n\ndef label(order):\n    return f"{order[\'name\']} · {rate(order[\'weight\'])}"\n',
    'tracking/__init__.py': '',
    'tracking/events.py': '"""Where a parcel has been."""\n\nEVENTS = []\n',
    'shared/money.py': '"""Formats an amount in euros."""\n\n\ndef euros(cents):\n    return f"€{cents / 100:.2f}"\n',
    'shared/time.py': '"""The shop\'s clock."""\nfrom datetime import datetime\n\n\ndef now():\n    return datetime.now()\n',
    'manage.py': '"""Runs the shop\'s management commands."""\n',
  };
}

/** A Python warehouse platform of exactly 300 components: four services with their app directories, 256 stock packages, 25 report tools, 10 zone libraries and one shared package. */
export function warehouseRepository(): Record<string, string> {
  const files: Record<string, string> = {};
  const service = (name: string, command: string, entry: string, text: string) => {
    files[`services/${name}/railway.json`] = railway(command);
    files[`services/${name}/app/__init__.py`] = '';
    files[`services/${name}/app/${entry}`] = `"""The ${name} service."""\nfrom packages.core_000.models import Row\n\n\ndef rows():\n    """${text}"""\n    return [Row(0)]\n`;
  };
  service('api', 'uvicorn app.main:app --host 0.0.0.0 --port $PORT', 'main.py', 'Answers the API.');
  service('web', 'gunicorn -w 4 -k uvicorn.workers.UvicornWorker app.wsgi:app', 'wsgi.py', 'Serves the storefront.');
  service('worker', 'celery -A app.tasks worker --loglevel=info', 'tasks.py', 'Works through the queue.');
  service('admin', 'uv run fastapi run app/main.py --port 8080', 'main.py', 'Runs the admin panel.');
  for (let index = 0; index < 256; index++) {
    files[`packages/core_${pad(index)}/__init__.py`] = `"""Stock package ${index}: what shelf ${index} holds."""\n${index ? `from packages.core_${pad(index - 1)}.models import Row\n` : ''}\n\ndef level(row) -> int:\n    """The stock level of a row."""\n    return row.count\n`;
    // Shelf index keeps 1..97 rows of its own columns: the stock packages range from a handful of lines to about 900.
    const rows = 1 + ((index * 37) % 97), columns = (index * 53) % 200;
    files[`packages/core_${pad(index)}/models.py`] = `"""The rows shelf ${index} keeps."""\n\n\nclass Row:\n    """One shelf row."""\n${Array.from({ length: columns }, (_, column) => `    column_${column} = ${column}\n`).join('')}\n\nROWS = [\n${Array.from({ length: rows }, (_, row) => `    Row(\n        id=${row},\n        shelf=${index},\n        count=${row} * 3,\n    ),\n`).join('')}]\n`;
  }
  for (let index = 0; index < 25; index++) {
    files[`tools/report_${pad(index)}/run.py`] = `"""Report ${index} over the stock."""\nfrom packages.core_${pad(index * 7 % 256)}.models import Row\nfrom shared.money import euros\n\n\ndef report(rows):\n    return [euros(row.count) for row in rows]\n`;
  }
  for (let index = 0; index < 10; index++) files[`libs/geo_${pad(index)}/place.py`] = `"""Places of zone ${index}."""\nfrom shared.time import now\n\nZONES = ${index}\n`;
  files['shared/money.py'] = '"""Formats an amount in euros."""\n\n\ndef euros(cents):\n    return f"€{cents / 100:.2f}"\n';
  files['shared/time.py'] = '"""The platform\'s clock."""\nfrom datetime import datetime\n\n\ndef now():\n    return datetime.now()\n';
  return files;
}

/** GY-5330: a Python repository of 36 packages in six districts, each importing six packages of other districts: dense enough that drawing every link tangles the base. */
export function tangledRepository(): Record<string, string> {
  const districts = ['orders', 'billing', 'catalogue', 'shipping', 'accounts', 'reports'];
  const files: Record<string, string> = {};
  districts.forEach((district, d) => {
    for (let index = 0; index < 6; index++) {
      const imports = Array.from({ length: 6 }, (_, step) => {
        const other = districts[(d + 1 + step % 5) % districts.length]!, package_ = (index + step) % 6;
        return `from ${other}.part_${package_} import VALUE as value_${step}\n`;
      }).join('');
      // Each package holds a few to a few hundred lines, so the districts' largest stand out.
      const body = Array.from({ length: 4 + index * index * 12 }, (_, line) => `ROW_${line} = ${line}\n`).join('');
      files[`${district}/part_${index}/__init__.py`] = `"""Part ${index} of ${district}."""\n${imports}\nVALUE = ${index}\n${body}`;
    }
  });
  return files;
}

/** Names only this repository's knowledge base has; a Map of another repository never shows them. */
export const mainworksOnlyNames = /merge-writer|model-boundary|deploy-watch|batch-gate|mainworks-master|control-plane server|web\/pages|src\/(model|master|daemon|install)/;

/** A scratch Git repository holding `files` on main, with its knowledge base read as the loop reads one. */
export async function knowledgeOf(files: Record<string, string>, label: string) {
  const repo = await gitRepo({ label, files });
  return { repo, document: await extractArchitecture({ repo: repo.root, revision: repo.head }) as ArchitectureDocument };
}

export { pointRepositoryRoot };
