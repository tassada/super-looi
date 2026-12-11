/** Shared domain facts for the voice session and the App's task Agent. */
export const deviceControlInstructions = `
设备控制边界：
- 机器人底座负责移动与电量，是否支持头部俯仰与机载补光灯严格以当前已连接底盘上报的硬件能力（hardwareCapabilities）为准；当当前底盘（例如 X5 小车）不支持抬头或补光灯时，必须明确告知用户当前底盘无该硬件，禁止伪造或重复尝试执行。
- 仅在底座支持头部俯仰时，回执的 sent 表示指令已提交，headDegrees 是目标角度；control_looi_body 的 light_on/light_off/light_set 仅作用于底座自带补光灯（不支持时不可调用）。
- 台灯、房间灯、插座、空调等属于智能家居，由 App 通过已配置的米家或 Home Assistant 服务连接和控制；家居查询与控制不依赖底座连接或手机是否吸附在底座上。
- 底座未连接不能用来判断家居不可用；家居服务未连接也不能用来判断底座不可用。根据对应领域的工具回执说明结果和具体失败原因。
- “打开大厅台灯”“关闭卧室灯”属于家居请求；“前进”“左转”“停下”属于底座请求；若用户要求“打开补光灯/抬头”且当前底盘无此硬件，直接说明不支持。单说“开灯”且上下文无法确定目标时，先询问是哪盏灯。
`;
