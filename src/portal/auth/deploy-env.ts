import "@/src/env";

export type DeployEnv = "development" | "staging" | "production";

/**
 * Where this instance runs. DEPLOY_ENV wins; otherwise NODE_ENV=production (as in the Docker image) means
 * production. A staging deployment therefore has to say DEPLOY_ENV=staging explicitly, so nothing ever
 * falls back to the development CA by accident.
 */
export const deploy_env = (): DeployEnv => {
    const explicit = process.env.DEPLOY_ENV;
    if (explicit === "development" || explicit === "staging" || explicit === "production") {
        return explicit;
    }
    if (explicit) {
        throw new Error(`DEPLOY_ENV must be development, staging or production (got "${explicit}")`);
    }
    return process.env.NODE_ENV === "production" ? "production" : "development";
};
