// ============================================================
// POLICY SDX.R1.00 - Connection Request Validation
// ============================================================

permit ( // Permit if all required fields are present and valid
    principal,
    action == SDX::Action::"SubmitConnectionRequest",
    resource is SDX::ConnectionRequest
)
when {
    // Required fields must be present and non-empty
    context has clientId &&
    context has serviceId &&
    context has environment &&
    context has isApproved &&
    context has policyVersion &&
    context has requesterDetails &&
    context has clientResources &&
    context.clientResources has gatewayPatterns &&
    context.clientResources.gatewayPatterns has "sdx-p2p-consumer.r1" &&

    // clientId and serviceId must be non-empty strings
    context.clientId != "" &&
    context.serviceId != "" &&

    // requesterDetails has scopes and its an array (ok to be empty)
    context.requesterDetails has scopes &&

    // isApproved is a boolean (its presence as a bool satisfies the type rule)
    (context.isApproved == true || context.isApproved == false)
};

forbid ( // Deny if any required field is missing or invalid
    principal,
    action == SDX::Action::"SubmitConnectionRequest",
    resource is SDX::ConnectionRequest
)
unless {
    context has clientId &&
    context has serviceId &&
    context has isApproved &&
    context.clientId != "" &&
    context.serviceId != ""
};

forbid ( // Deny if connection request is not approved
    principal,
    action == SDX::Action::"SubmitConnectionRequest",
    resource is SDX::ConnectionRequest
)
unless {
    context.isApproved == true
};

forbid ( // Deny unless the managed R1 security settings are canonical
    principal,
    action == SDX::Action::"SubmitConnectionRequest",
    resource is SDX::ConnectionRequest
)
unless {
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades has token &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.token.consumerMatch == true &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.token.consumerMatchClaim == "azp" &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.token.consumerMatchClaimCustomId == true &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.token.consumerMatchIgnoreNotFound == false &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.token.allowedAud == context.globals.environment.sdx_token_exchange_client_id &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades has acl &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades has tokenExchange &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.tokenExchange.clientId == context.globals.environment.sdx_token_exchange_client_id &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.tokenExchange.targetPrivacyZoneScope == context.requesterDetails.service.privacyZone &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.tokenExchange.scopes == context.globals.managedApplicationScopes &&
    context.globals.managedApplicationScopes != [] &&
    !(context.clientResources.gatewayPatterns["sdx-p2p-consumer-access.r1"] has integrationClientId) &&
    context has serviceResources &&
    context.serviceResources has gatewayPatterns &&
    context.serviceResources.gatewayPatterns has "sdx-p2p-provider.r1" &&
    context.serviceResources.gatewayPatterns["sdx-p2p-provider.r1"].upgrades has token &&
    context.serviceResources.gatewayPatterns["sdx-p2p-provider.r1"].upgrades.token.consumerMatch == false &&
    context.serviceResources.gatewayPatterns["sdx-p2p-provider.r1"].upgrades.token.allowedAud == context.globals.environment.sdx_token_exchange_client_id &&
    !(context.serviceResources.gatewayPatterns["sdx-p2p-provider.r1"].upgrades has tokenExchange)
};

forbid ( // Deny unless both sides use the environment's shared client runtime
    principal,
    action == SDX::Action::"SubmitConnectionRequest",
    resource is SDX::ConnectionRequest
)
unless {
    context.globals.environment has client_runtime_override &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"] has clientRuntimeOverride &&
    context.serviceResources.gatewayPatterns["sdx-p2p-provider.r1"] has clientRuntimeOverride &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].clientRuntimeOverride == context.globals.environment.client_runtime_override &&
    context.serviceResources.gatewayPatterns["sdx-p2p-provider.r1"].clientRuntimeOverride == context.globals.environment.client_runtime_override
};


forbid ( // P2P mapping mode cannot be downgraded or customized by a connection
    principal,
    action == SDX::Action::"SubmitConnectionRequest",
    resource is SDX::ConnectionRequest
)
when {
    context.globals.environment has sdx_token_exchange_endpoints
}
unless {
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.tokenExchange has tokenEndpoints &&
    !(context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.tokenExchange has tokenEndpoint) &&
    context.clientResources.gatewayPatterns["sdx-p2p-consumer.r1"].upgrades.tokenExchange.tokenEndpoints == context.globals.environment.sdx_token_exchange_endpoints
};
