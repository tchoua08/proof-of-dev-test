/**
 * POST /api/mint-authorization
 *
 * Creates a short-lived backend signature that authorizes one wallet to mint
 * its computed ProofOfDev score. The smart contract verifies this signature
 * before minting, so users cannot submit arbitrary score values directly.
 */

import { NextRequest, NextResponse } from "next/server";
import { ethers } from "ethers";
import { handleApiError } from "@/lib/errors/errorHandler";
import { AppError } from "@/lib/errors/AppError";
import { ReputationProfile } from "@/lib/types";

export const runtime = "nodejs";

const SEPOLIA_CHAIN_ID = 11155111n;
const AUTHORIZATION_TTL_SECONDS = 10 * 60;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const MINT_NONCE_ABI = [
  "function mintNonces(address account) view returns (uint256)",
] as const;

interface MintAuthorizationRequest {
  address?: unknown;
  profile?: unknown;
}

function getMintSigner(): ethers.Wallet {
  const privateKey =
    process.env.MINT_AUTHORIZER_PRIVATE_KEY ?? process.env.ATTESTER_PRIVATE_KEY;

  if (!privateKey || privateKey === `0x${"0".repeat(64)}`) {
    throw AppError.invalidRequest(
      "MINT_AUTHORIZER_PRIVATE_KEY is not configured"
    );
  }

  return new ethers.Wallet(privateKey);
}

function getContractAddress(): string {
  const contractAddress = process.env.NEXT_PUBLIC_CONTRACT_ADDRESS ?? ZERO_ADDRESS;

  if (!ethers.isAddress(contractAddress) || contractAddress === ZERO_ADDRESS) {
    throw AppError.invalidRequest("NEXT_PUBLIC_CONTRACT_ADDRESS is not configured");
  }

  return ethers.getAddress(contractAddress);
}

function getSepoliaProvider(): ethers.JsonRpcProvider {
  const alchemyKey = process.env.NEXT_PUBLIC_ALCHEMY_API_KEY;

  if (!alchemyKey) {
    throw AppError.invalidRequest("NEXT_PUBLIC_ALCHEMY_API_KEY is not configured");
  }

  return new ethers.JsonRpcProvider(
    `https://eth-sepolia.g.alchemy.com/v2/${alchemyKey}`
  );
}

function validateProfile(profile: unknown): ReputationProfile {
  if (!profile || typeof profile !== "object") {
    throw AppError.invalidRequest("profile is required");
  }

  const candidate = profile as ReputationProfile;
  if (
    typeof candidate.score !== "number" ||
    !candidate.summary ||
    typeof candidate.summary.contractCount !== "number" ||
    typeof candidate.summary.verifiedContractCount !== "number" ||
    typeof candidate.summary.hasENS !== "boolean"
  ) {
    throw AppError.invalidRequest("profile has an invalid shape");
  }

  return candidate;
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as MintAuthorizationRequest;
    const { address, profile } = body;

    if (typeof address !== "string" || !ethers.isAddress(address)) {
      throw AppError.invalidAddress("address must be a valid Ethereum address");
    }

    const recipient = ethers.getAddress(address);
    const reputation = validateProfile(profile);
    const contractAddress = getContractAddress();
    const signer = getMintSigner();
    const provider = getSepoliaProvider();
    const contract = new ethers.Contract(contractAddress, MINT_NONCE_ABI, provider);

    const nonce = await contract.mintNonces(recipient);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + AUTHORIZATION_TTL_SECONDS);

    // This must match ProofOfDev.mint exactly. The contract hashes the same
    // fields with abi.encode, then applies the Ethereum signed-message prefix.
    const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
      [
        "address",
        "uint256",
        "address",
        "uint256",
        "uint256",
        "uint256",
        "bool",
        "uint256",
        "uint256",
      ],
      [
        contractAddress,
        SEPOLIA_CHAIN_ID,
        recipient,
        BigInt(reputation.score),
        BigInt(reputation.summary.contractCount),
        BigInt(reputation.summary.verifiedContractCount),
        reputation.summary.hasENS,
        nonce,
        deadline,
      ]
    );

    const messageHash = ethers.keccak256(encoded);
    const signature = await signer.signMessage(ethers.getBytes(messageHash));

    return NextResponse.json({
      deadline: deadline.toString(),
      nonce: nonce.toString(),
      signature,
      signer: await signer.getAddress(),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
