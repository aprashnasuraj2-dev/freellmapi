import { describe, expect, it } from 'vitest';
import { labRequest, labAnswer } from './experiment-lab';

describe('experiment lab protocol contracts', () => {
  it('builds three bounded text-only request formats without routing overrides or credentials', () => {
    for (const protocol of ['chat','messages','responses'] as const) {
      const request = labRequest(protocol,'fixture-model','same input',128,0);
      expect(request.path).toBe(protocol==='chat'?'/v1/chat/completions':protocol==='messages'?'/v1/messages':'/v1/responses');
      expect(request.body).toMatchObject({model:'fixture-model',temperature:0});
      expect(request.body).not.toHaveProperty('provider');
      expect(request.body).not.toHaveProperty('tools');
      expect(request.body).not.toHaveProperty('apiKey');
      expect(request.body).toHaveProperty(protocol==='responses'?'max_output_tokens':'max_tokens',128);
    }
  });
  it('extracts actual answer text across dialects, not error messages or metadata', () => {
    expect(labAnswer('chat',JSON.stringify({choices:[{message:{content:'a'}}]}))).toBe('a');
    expect(labAnswer('messages',JSON.stringify({content:[{type:'thinking',text:'ignore'},{type:'text',text:'a'}]}))).toBe('a');
    expect(labAnswer('responses',JSON.stringify({output:[{content:[{type:'output_text',text:'a'}]}]}))).toBe('a');
    expect(labAnswer('responses','{"error":{"message":"not answer"}}')).toBe('');
    expect(labAnswer('chat','invalid')).toBe('');
  });
});
