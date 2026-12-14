import { registerKnowledgeTools } from './tools.js';
export const name = 'dsh-knowledge';
export const inject = [
    'tools'
];
export function apply(ctx, config = {}) {
    registerKnowledgeTools(ctx, config);
    try {
        const anyCtx = ctx;
        if (typeof anyCtx.inject === 'function') {
            anyCtx.inject([
                'webServer'
            ], (webCtx)=>{
                const w = webCtx;
                w.effect(()=>w.webServer.register({
                        kind: 'exact',
                        path: '/plugins/dsh-knowledge/self-check',
                        handler: (_req, res)=>{
                            res.statusCode = 200;
                            res.setHeader('content-type', 'application/json; charset=utf-8');
                            res.end(JSON.stringify({
                                plugin: name,
                                applied: true,
                                tools: [
                                    'knowledge_recall',
                                    'knowledge_read',
                                    'knowledge_remember'
                                ]
                            }, null, 2));
                        }
                    }));
            });
        }
    } catch  {}
}
