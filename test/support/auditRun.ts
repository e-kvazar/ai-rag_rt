/**
 * Run by assignment.test.ts as a process of its own, so that everything the service prints
 * can be captured. Prints nothing itself: the responses are sent to the parent as a message.
 */
import { createAuditLogger } from '../../src/audit/logger.ts';
import { CANARY, FIXTURE_FILES, openAIModel, QUESTIONS, startDemo } from './demo.ts';

let reply: (() => Response) | undefined; // a function, because a retry needs a new Response
let crash = false;
const { model } = openAIModel(() => reply?.());

const demo = await startDemo({
  audit: createAuditLogger(), // the default sink
  model: {
    answer(input) {
      if (crash) throw new Error(`${CANARY} ${JSON.stringify(input)}`);
      return model.answer(input);
    },
  },
  files: {
    ...FIXTURE_FILES,
    extractPages: (pdf) => {
      if (pdf.includes(CANARY)) throw new Error(`${CANARY} ${pdf.toString()}`);
      return FIXTURE_FILES.extractPages(pdf);
    },
  },
});
const { ask, delivery, review, post, upload } = demo;

await ask('op-101', QUESTIONS.approver, delivery);
await ask('rev-201', QUESTIONS.approver, delivery);
await ask('rev-202', QUESTIONS.cartons, delivery);
await ask('rev-201', QUESTIONS.cost);
await ask('rev-202', QUESTIONS.cost);
await ask('op-101', QUESTIONS.cost);
await ask('rev-201', QUESTIONS.protectedValues);
await ask('op-101', QUESTIONS.guessing);
// Denied
await ask('rev-202', QUESTIONS.cost, review);
await ask('op-101', QUESTIONS.cost, review);
await ask('rev-201', QUESTIONS.cost, `doc-${CANARY}`);
await upload('op-101', `visibility=shared&allowedUserId=${CANARY}`, FIXTURE_FILES.delivery);
await post(CANARY, '/answer', 'application/json', JSON.stringify({ question: QUESTIONS.cost }));
// Invalid
await ask('rev-201', { question: QUESTIONS.cost, [CANARY]: CANARY });
await post('demo-rev-201-local', '/answer', 'application/json', `{"question": "${CANARY}`);
await upload('rev-201', `visibility=${CANARY}`, FIXTURE_FILES.delivery);
// Failing
await upload('rev-201', 'visibility=shared', Buffer.from(`%PDF-${CANARY}`));
reply = () => Response.json({ error: { message: `${CANARY} ${QUESTIONS.approver}` } }, { status: 400 });
await ask('rev-201', `${QUESTIONS.approver} ${CANARY}`);
reply = () => Response.json({ choices: [{ message: { content: `{"${CANARY}": ${CANARY}` }, finish_reason: 'stop' }] });
await ask('rev-201', `${QUESTIONS.approver} ${CANARY}`);
reply = () => {
  throw new Error(CANARY);
};
await ask('rev-201', `${QUESTIONS.approver} ${CANARY}`);
crash = true;
await ask('rev-201', `${QUESTIONS.approver} ${CANARY}`);

await demo.close();
process.send!(demo.responses, () => process.disconnect());
