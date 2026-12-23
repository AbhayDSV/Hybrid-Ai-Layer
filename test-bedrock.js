require("dotenv").config();

const {
  generateCloud
} = require("./src/providers/bedrock.provider");

async function test() {
  try {
    const result = await generateCloud(
      "Who won the ICC Men's Cricket World Cup in 2023?"
    );

    console.log("SUCCESS:", {
      provider: result.provider,
      model: result.model,
      answer: result.answer
    });
  } catch (error) {
    console.error("FAILED:", {
      name: error.name,
      message: error.message,
      status: error.$metadata?.httpStatusCode
    });

    process.exitCode = 1;
  }
}

test();
