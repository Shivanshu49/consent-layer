"""POST /predict. It keeps nothing between two calls and writes nothing."""

from fastapi import FastAPI

from trust_ml.model import Answer, Request, predict

app = FastAPI(title="Consent Layer trust model", docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.post("/predict")
def judge(request: Request) -> Answer:
    return predict(request)
