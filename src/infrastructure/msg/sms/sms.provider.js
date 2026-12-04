const { apitxtService } = require("../../../integrations/apitxt");
const { SMS_PROVIDER_NAMES } = require("./sms.constants");
const { SmsConfigurationError } = require("./sms.errors");

class ApitxtSmsProvider {
  constructor(config) {
    this.config = config;
    this.name = SMS_PROVIDER_NAMES.APITXT;
  }

  async send({ mobile, message, template, templateKey, header }) {
    if (template.otp) {
      const providerTemplate = this.config.otpProviderTemplates?.[templateKey];
      const validityParameter = this.config.otpValidityParameter;
      const reservedParameters = new Set(["authkey", "mobile", "otp", "channel", "template_id", "country", "template_name", "project_ref_id", "sender", "dlt_pe_id"]);
      if (validityParameter && (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(validityParameter) || reservedParameters.has(validityParameter.toLowerCase()))) {
        throw new SmsConfigurationError("APITXT_OTP_VALIDITY_PARAMETER must be a separate provider variable name");
      }
      return apitxtService.sendSmsOtp({
        authKey: this.config.apiKey,
        url: this.config.otpApiUrl || undefined,
        mobile,
        otp: message.variables.otp,
        channel: "sms",
        templateId: providerTemplate?.referenceId || template.templateId,
        validityMinutes: message.variables.validityMinutes,
        // Login and registration templates use fixed validity text; only OTP varies.
        validityParameter: ["LOGIN_OTP", "REGISTER_OTP", "SELLER_REGISTER_OTP"].includes(templateKey)
          ? undefined
          : this.config.otpValidityParameter,
        country: this.config.country,
      });
    }
    if (!this.config.apiUrl) {
      throw new SmsConfigurationError("SMS_API_URL is required for transactional/service SMS");
    }
    return apitxtService.sendDltSms({
      url: this.config.apiUrl,
      method: this.config.apiMethod,
      mobile,
      message: message.text,
      sender: header,
      templateId: template.templateId,
      peId: this.config.peId,
      route: this.config.route,
      country: this.config.country,
      username: this.config.username,
      password: this.config.password,
      apiKey: this.config.apiKey,
    });
  }
}

const createSmsProvider = (config) => {
  if (config.provider === SMS_PROVIDER_NAMES.APITXT) return new ApitxtSmsProvider(config);
  throw new SmsConfigurationError(`Unsupported SMS provider: ${config.provider}`);
};

module.exports = { ApitxtSmsProvider, createSmsProvider };
