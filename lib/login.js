'use strict';

// 登入 Discord。連不上的時候（例如主機剛開機、網路還沒通），等一下就結束程式，讓 pm2 重新啟動再試。
// discord.js 登入失敗不會自己重試；只記錯誤的話，程序會一直開著卻是離線的。
const RETRY_SECONDS = 30;

// 這些要改設定才會好，重試沒有用；而且 Discord 一天登入超過 1000 次會把 token 重設。
function needsFix(error) {
  return error.code === 'TokenInvalid' || /disallowed intents|invalid intents|authentication failed/i.test(error.message);
}

function login(client, token, name = '') {
  return client.login(token).catch((error) => {
    if (needsFix(error)) {
      console.error(`${name}登入失敗，請檢查 token 和 Intent 設定（不會自動重試）：`, error.message);
      return;
    }
    console.error(`${name}登入失敗，${RETRY_SECONDS} 秒後結束程式，由 pm2 重新啟動再試：`, error.message);
    setTimeout(() => process.exit(1), RETRY_SECONDS * 1000);
  });
}

module.exports = { login };
