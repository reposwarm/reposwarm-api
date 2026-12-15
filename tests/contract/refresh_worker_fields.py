"""Print the worker's workflow request fields as JSON.

Refresh tests/contract/worker-request-fields.json after the worker changes
src/models/workflows.py (pydantic 2 needed, e.g. the worker's own venv):

    git clone https://github.com/reposwarm/reposwarm /path/to/reposwarm
    python tests/contract/refresh_worker_fields.py /path/to/reposwarm/src \
        > tests/contract/worker-request-fields.json

Then fix src/routes/investigate.ts until tests/contract passes again.
"""
import json, sys, typing
sys.path.insert(0, sys.argv[1])
from models.workflows import InvestigateSingleRepoRequest, InvestigateReposRequest, ConfigOverrides
def fields(m):
    out = {}
    for name, f in m.model_fields.items():
        t = f.annotation
        args = [a for a in typing.get_args(t) if a is not type(None)]
        base = args[0] if args else t
        out[name] = {"type": getattr(base, "__name__", str(base)), "required": f.is_required()}
    return out
print(json.dumps({
  "_source": "reposwarm/reposwarm src/models/workflows.py; regenerate with tests/contract/refresh_worker_fields.py",
  "InvestigateSingleRepoWorkflow": fields(InvestigateSingleRepoRequest),
  "InvestigateSingleRepoWorkflow.config_overrides": fields(ConfigOverrides),
  "InvestigateReposWorkflow": fields(InvestigateReposRequest),
}, indent=2))
