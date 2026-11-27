/** Guild-scoped /sig registration. Chinese option names are supported.
 * https://docs.discord.com/developers/interactions/application-commands#application-command-naming
 * Manage Guild is checked per subcommand at runtime because Discord permissions
 * attach to a whole top-level command, not individual subcommands.
 */
export interface CommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: Array<{ name: string; value: string | number }>;
  options?: CommandOption[];
  channel_types?: number[];
  min_value?: number;
  max_value?: number;
  min_length?: number;
  max_length?: number;
}

function sub(name: string, description: string, options?: CommandOption[]): CommandOption {
  return { type: 1, name, description, ...(options ? { options } : {}) };
}

export const BOT_DISPLAY_NAME = '陳秉均(機器人世界線)';

export const ADMIN_SUBCOMMANDS = new Set(["設定", "狀態", "補文", "撤選", "撤圖", "關鍵字"]);

export const SIG_COMMAND = {
  name: "sig",
  description: `${BOT_DISPLAY_NAME}。收金句、抽圖、看段位。`,
  type: 1,
  options: [
    sub("抽籤", "抽一篇給你看。"),
    sub("抽增幅", "這把靠它了。"),
    sub("抽圖", "看看誰又長這樣。", [
      { type: 6, name: "成員", description: "要看誰？留空從馬鈴薯抽" },
      { type: 3, name: "時間", description: "想看什麼時候？留空隨機", max_length: 80 },
    ]),
    sub("封神榜", "本週前三，榜名我取的。"),
    sub("殿堂", "每週被推上來的金句。", [{ type: 4, name: "頁數", description: "翻到第幾頁", min_value: 1, max_value: 100_000 }]),
    sub("段位", "看看你練到哪了。", [{ type: 6, name: "成員", description: "看誰的段位？留空看自己" }]),
    sub("群雄榜", "看看誰排在前面。"),
    sub("說明", "會的差不多就這些。"),
    sub("設定", "調整頻道和功能。", [
      {
        type: 3, name: "動作", description: "要改哪裡", required: true,
        choices: [
          { name: "設定考古頻道", value: "post_channel" },
          { name: "設定殿堂頻道", value: "featured_channel" },
          { name: "設定管理頻道", value: "admin_channel" },
          { name: "啟用聊天頻道", value: "chat_enable" },
          { name: "停用聊天頻道", value: "chat_disable" },
          { name: "開啟每日考古", value: "archaeology_on" },
          { name: "關閉每日考古", value: "archaeology_off" },
          { name: "開啟隨機插話", value: "ambient_on" },
          { name: "關閉隨機插話", value: "ambient_off" },
          { name: "建立段位身分組", value: "roles_create" },
          { name: "綁定段位身分組", value: "role_bind" },
          { name: "開啟金句蒐集", value: "source_on" },
          { name: "關閉金句蒐集", value: "source_off" },
        ],
      },
      { type: 7, name: "頻道", description: "要在哪裡", channel_types: [0, 5] },
      {
        type: 4, name: "段位", description: "選擇要綁定的段位", min_value: 1, max_value: 6,
        choices: [
          { name: "初醒西格馬", value: 1 }, { name: "自在西格馬", value: 2 },
          { name: "沉著西格馬", value: 3 }, { name: "獨行西格馬", value: 4 },
          { name: "破框西格馬", value: 5 }, { name: "傳說西格馬", value: 6 },
        ],
      },
      { type: 8, name: "身分組", description: "選擇段位身分組" },
    ]),
    sub("狀態", "看一下有沒有正常做事。"),
    sub("補文", "這句漏了？丟連結給我。", [
      { type: 3, name: "連結", description: "本伺服器的原訊息連結", required: true, max_length: 500 },
    ]),
    sub("撤選", "把這篇撤掉。", [
      { type: 3, name: "貼文", description: "金句片段或 Discord 訊息連結", required: true, max_length: 500 },
    ]),
    sub("撤圖", "這張先不要。", [
      { type: 3, name: "連結", description: "本伺服器的圖片訊息連結", required: true, max_length: 500 },
    ]),
    sub("關鍵字", "設定我什麼時候插話。", [
      {
        type: 3, name: "動作", description: "要怎麼接話", required: true,
        choices: [
          { name: "新增關鍵字或別名", value: "add" }, { name: "移除誤觸詞", value: "remove" },
          { name: "停用冒泡", value: "disable" }, { name: "啟用冒泡", value: "enable" },
          { name: "查看關鍵字", value: "list" },
        ],
      },
      { type: 3, name: "貼文", description: "查單篇就填，留空看全部", max_length: 500 },
      { type: 3, name: "詞", description: "要新增或移除的關鍵字", min_length: 2, max_length: 40 },
      { type: 4, name: "頁數", description: "全部關鍵字的第幾頁", min_value: 1, max_value: 100_000 },
    ]),
  ],
};

export const SIG_COMMANDS = [SIG_COMMAND];
