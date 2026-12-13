// Usage: node scripts/hash-password.js            (prompts for the password; input is hidden)
//        ADMIN_PW='...' node scripts/hash-password.js
// Prints a bcrypt hash to paste into ADMIN_USERS_JSON (Render env var) as "passwordHash".
// The plaintext password is never written to disk or printed.
const bcrypt = require('bcrypt');
const readline = require('readline');

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = function (str) { if (str.includes(question)) rl.output.write(str); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

(async () => {
  const pw = process.env.ADMIN_PW || await ask('New password: ');
  if (!pw || pw.length < 12) {
    console.error('Use a password of at least 12 characters.');
    process.exit(1);
  }
  console.log(await bcrypt.hash(pw, 12));
})();
